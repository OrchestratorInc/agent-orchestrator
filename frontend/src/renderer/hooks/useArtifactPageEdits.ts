import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../lib/bridge";
import { holdWindowChatDraftRisk, isChatDraftFlushForUnload, registerChatDraftFlusher } from "../lib/chat-draft-boundary";
import { useUiStore } from "../stores/ui-store";
import { fetchArtifactSource, saveSessionArtifactFileNow, updateSessionArtifactFile, type ArtifactSource } from "./useSessionWorkspaceFiles";

const MAX_UNDO = 20;

// Every editor's hand-over of text typed but not saved yet, for a page about to go away.
const handovers = new Set<() => void>();
// While the page is going away, a change is sent at once (saveSessionArtifactFileNow): later steps would never run.
let leaving = false;
let listening = false;
// Hand-overs running now: what they hand over keeps the window asking if it cannot be saved.
let handingOver = 0;
// Files with a handed-over change that was refused or failed: close and quit keep asking until a later save of the
// file succeeds or the person drops the edit (discardUnsaved).
const unsavedFiles = new Map<string, () => void>();

function leave(): void {
	leaving = true;
	for (const handover of Array.from(handovers)) {
		try {
			handover();
		} catch (error) {
			console.error(error);
		}
	}
	// The page stayed (the person chose to): changes are queued again.
	window.setTimeout(() => { leaving = false; });
}

function listenForLeaving(): void {
	if (listening) return;
	listening = true;
	// The shell's beforeunload flushes as unloading (isChatDraftFlushForUnload); pagehide covers a page left without it.
	window.addEventListener("pagehide", leave);
}

function isStale(error: unknown): boolean {
	const failure = error as { cause?: { code?: string }; code?: string } | null;
	return (failure?.code ?? failure?.cause?.code) === "ARTIFACT_FILE_STALE";
}

export interface ArtifactPageChange {
	/**
	 * The source with the change in it, or null when it cannot be made there.
	 * `older`, for a change made on the page with `rebase` "reload": the page's
	 * content, given when `source` is a newer file than it.
	 */
	apply: (source: string, older?: string) => string | null;
	/** The page already shows the change, so it is not reloaded for it. */
	shown?: () => boolean;
	/** Made on the page shown, so it is refused once that page has reloaded, unless `rebase` is "reload". */
	onPage?: boolean;
	/**
	 * `apply` checks what it changes for itself, so it is given a newer file too
	 * instead of being refused for it. "reload" reloads the page shown to that
	 * file, as for any change from elsewhere; "adopt" takes it as seen with no
	 * reload, for a view drawn from `content` itself. Unset, it is refused.
	 */
	rebase?: "reload" | "adopt";
	onSaved?: () => void;
	onRefused: () => void;
	onFailed?: (error?: unknown) => void;
	/** A failure to save is not told again: this is one more try. */
	quiet?: boolean;
	/** What was typed, to copy from the message when it is refused or fails and its view will not keep it. */
	typed?: string;
}

/**
 * A person's changes to a local HTML artifact, written into its source one
 * after another and kept to undo. `shown` is the revision the page is at: it
 * moves on for what the page does not show yet, not for what was typed on it.
 */
export function useArtifactPageEdits({ path, rawUrl, revision, sessionId }: { path: string; rawUrl?: string; revision: string; sessionId: string }) {
	const { t } = useTranslation();
	const [typing, setTyping] = useState(false);
	// Once editing was on, the file's revision the page shows: one it made itself is not a new one.
	const [held, setHeld] = useState<string | null>(null);
	const [reloads, setReloads] = useState(0);
	const [content, setContent] = useState<string | null>(null);
	// The content as last set, at once: what a change sent while leaving is made on.
	const known = useRef<string | null>(null);
	const [unreadable, setUnreadable] = useState(false);
	const target = `${held ?? revision}${reloads ? `#${reloads}` : ""}`;
	const [shown, setShown] = useState(target);
	// A reload would drop what is being typed: it waits for that edit to finish.
	if (!typing && shown !== target) setShown(target);

	// The fingerprint of the content the page shows.
	const seen = useRef<string | null>(null);
	// The fingerprint the next shown page will have, while the page shown is out of date.
	const nextSeen = useRef<string | null>(null);
	// The content the page shows, while nextSeen is set.
	const pageContent = useRef<string | null>(null);
	// The fingerprint this view last wrote: the only file the page may stay behind for, because it already shows the change.
	const written = useRef<string | null>(null);
	const generation = useRef(0);
	useLayoutEffect(() => {
		generation.current += 1;
		if (nextSeen.current === null) return;
		seen.current = nextSeen.current;
		nextSeen.current = null;
	}, [shown]);
	const past = useRef<string[]>([]);
	const future = useRef<string[]>([]);
	const work = useRef<Promise<void>>(Promise.resolve());
	// Steps queued and not finished yet.
	const steps = useRef(0);
	const enqueue = useCallback((step: () => Promise<void>) => {
		steps.current += 1;
		work.current = work.current.then(step).catch((error: unknown) => {
			useUiStore.getState().showGlobalToast(t("artifacts.editText.failed"), error instanceof Error ? error.message : undefined, "error");
		}).finally(() => { steps.current -= 1; });
		return work.current;
	}, [t]);
	const read = useCallback(() => fetchArtifactSource(sessionId, path, rawUrl, t("files.error.loadArtifact")), [path, rawUrl, sessionId, t]);
	const write = useCallback(async (source: ArtifactSource, next: string, sent?: Promise<{ fileFingerprint: string }>) => {
		const saved = await (sent ?? updateSessionArtifactFile({ content: next, expectedFileFingerprint: source.fingerprint, path, sessionId }));
		written.current = saved.fileFingerprint;
		// The artifact folder's watch (artifact-file-events.ts) refreshes the file and the list for this write.
		// While the page shown is out of date, the one it reloads to is this write's.
		if (nextSeen.current === null) seen.current = saved.fileFingerprint;
		else nextSeen.current = saved.fileFingerprint;
	}, [path, sessionId]);

	/** Starts keeping the page as it is through the person's own saves. */
	const hold = useCallback(() => {
		setHeld((current) => current ?? revision);
		void enqueue(async () => {
			if (seen.current !== null) return;
			try {
				const source = await read();
				seen.current = source.fingerprint;
				known.current = source.content;
				setContent(source.content);
			} catch {
				setUnreadable(true);
			}
		});
	}, [enqueue, read, revision]);

	useEffect(() => {
		if (held === null || held === revision) return;
		let current = true;
		void enqueue(async () => {
			const source = await read();
			if (!current) return;
			if (source.fingerprint === (nextSeen.current ?? seen.current)) {
				// A read can already have the newer file the page has not loaded yet (opened again just as an agent rewrote it):
				// the page moves on to it, so it never shows another version than the one its edits go to.
				if (source.fingerprint !== written.current) setHeld(revision);
				return;
			}
			if (nextSeen.current === null) pageContent.current = known.current;
			nextSeen.current = source.fingerprint;
			past.current = [];
			future.current = [];
			known.current = source.content;
			setContent(source.content);
			setHeld(revision);
		});
		return () => { current = false; };
	}, [enqueue, held, read, revision]);

	// This view's editors' hand-overs: with one, each change counts as unsaved for the window until it is saved or refused.
	const mine = useRef(new Set<() => void>());
	/**
	 * Lets an editor hand over text typed but not saved yet. `handover` asks for
	 * that change now (change(), at once) and does nothing when there is none.
	 * It runs on the window's draft flush before a close or quit, when the page
	 * goes away (reload) and when the returned unregister runs (unmount). Pass a
	 * stable function. From then until the change is saved or refused, close and
	 * quit wait for it, and ask once they stop waiting.
	 */
	const registerHandover = useCallback((handover: () => void) => {
		const run = () => {
			handingOver += 1;
			try {
				handover();
			} finally {
				handingOver -= 1;
			}
		};
		mine.current.add(handover);
		handovers.add(run);
		listenForLeaving();
		const unflush = registerChatDraftFlusher(run);
		return () => {
			unflush();
			handovers.delete(run);
			run();
			mine.current.delete(handover);
		};
	}, []);

	const file = `${sessionId}\n${path}`;
	// Counts each time the person is told what was lost, or an edit is dropped: the file's own warning is not needed for it then.
	const dealtWith = useRef(0);
	const discardUnsaved = useCallback(() => {
		dealtWith.current += 1;
		unsavedFiles.get(file)?.();
		unsavedFiles.delete(file);
	}, [file]);
	const keepUnsaved = useCallback(() => {
		if (!unsavedFiles.has(file)) unsavedFiles.set(file, holdWindowChatDraftRisk("unsaved-artifact-edits"));
	}, [file]);

	/** Says an edit did not reach the file. With text, it can be copied from the message, and the window asks until it is copied or dismissed. */
	const tellLost = useCallback((title: string, body?: string, text = "") => {
		dealtWith.current += 1;
		if (!text.trim()) return useUiStore.getState().showGlobalToast(title, body, "error");
		// Its own, which no other message or save lets go.
		const release = holdWindowChatDraftRisk("unsaved-artifact-edits");
		useUiStore.getState().showGlobalToast(title, body, {
			action: { label: t("artifacts.docs.copyText"), run: () => void aoBridge.clipboard.writeText(text).then(release) },
			durationMs: 0,
			onDismiss: release,
			tone: "error",
		});
	}, [t]);

	const change = useCallback(({ apply, shown: isShown, onPage, rebase, onSaved, onRefused, onFailed, quiet, typed }: ArtifactPageChange) => {
		const from = generation.current;
		// What the page shows: a change made on it is made on this.
		const older = (nextSeen.current === null ? known.current : pageContent.current) ?? "";
		const handed = handingOver > 0;
		let done = false;
		const tell = (say: () => void) => {
			const before = dealtWith.current;
			say();
			if (dealtWith.current !== before) done = true;
		};
		const refuse = () => tell(() => {
			onFailed?.();
			tellLost(t("artifacts.editText.failed"), t("artifacts.editText.changedDetail"), typed);
		});
		const attempt = async (retry: boolean): Promise<void> => {
			const outdated = () => (onPage && rebase !== "reload" && from !== generation.current) || (nextSeen.current !== null && !rebase);
			if (outdated()) return refuse();
			const source = await read();
			if (outdated()) return refuse();
			if (rebase === "adopt") {
				// Also when a newer file is only waiting to be shown: a later reload must not take an older fingerprint back as seen.
				if (source.fingerprint !== seen.current || nextSeen.current !== null) {
					seen.current = source.fingerprint;
					nextSeen.current = null;
					past.current = [];
					future.current = [];
					known.current = source.content;
					setContent(source.content);
				}
			} else if (source.fingerprint !== (nextSeen.current ?? seen.current)) {
				if (nextSeen.current === null) pageContent.current = known.current;
				nextSeen.current = source.fingerprint;
				past.current = [];
				future.current = [];
				known.current = source.content;
				setContent(source.content);
				setReloads((count) => count + 1);
				if (!rebase) return refuse();
			}
			// Made on a page older than the file: it goes into the newer file only where it cannot land on another element.
			const moved = onPage && rebase === "reload" && (nextSeen.current !== null || from !== generation.current);
			const next = apply(source.content, moved ? older : undefined);
			if (next === null) return moved ? refuse() : tell(onRefused);
			try {
				await write(source, next);
			} catch (error) {
				if (retry && isStale(error)) return attempt(false);
				throw error;
			}
			saved(source, next, moved);
		};
		const saved = (source: ArtifactSource, next: string, moved = false) => {
			past.current = [...past.current, source.content].slice(-MAX_UNDO);
			future.current = [];
			known.current = next;
			setContent(next);
			if (moved || !isShown?.()) setReloads((count) => count + 1);
			done = true;
			discardUnsaved();
			onSaved?.();
		};
		const failed = (error: unknown) => {
			tell(() => onFailed?.(error));
			if (quiet) return;
			if (!typed) throw error;
			tell(() => tellLost(t("artifacts.editText.failed"), error instanceof Error ? error.message : undefined, typed));
		};
		const opted = mine.current.size > 0;
		// Kept before the change's own hold goes, so a waiting close never sees the window clear in between.
		const settle = (release?: () => void) => () => {
			if (handed && !done) keepUnsaved();
			release?.();
		};
		// Going away with nothing else queued: made on the content known and sent before this returns.
		if ((leaving || isChatDraftFlushForUnload()) && opted && steps.current === 0 && known.current !== null && seen.current !== null && nextSeen.current === null) {
			const source = { content: known.current, fingerprint: seen.current };
			const next = apply(source.content);
			if (next === null) {
				tell(onRefused);
				return settle()();
			}
			const sending = saveSessionArtifactFileNow({ content: next, expectedFileFingerprint: source.fingerprint, path, sessionId });
			// The daemon may still refuse it, as for a file just rewritten, so the window asks until it has answered.
			const release = holdWindowChatDraftRisk("unsaved-artifact-edits");
			const finish = async (): Promise<void> => {
				try {
					await write(source, next, sending);
				} catch (error) {
					if (isStale(error)) return attempt(false);
					throw error;
				}
				saved(source, next);
			};
			void enqueue(() => finish().catch(failed)).finally(settle(release));
			return;
		}
		const release = opted ? holdWindowChatDraftRisk("unsaved-artifact-edits") : undefined;
		void enqueue(() => attempt(true).catch(failed)).finally(settle(release));
	}, [discardUnsaved, enqueue, keepUnsaved, path, read, sessionId, t, tellLost, write]);

	const stepHistory = useCallback((redo: boolean) => void enqueue(async () => {
		const [from, to] = redo ? [future, past] as const : [past, future] as const;
		const next = from.current.at(-1);
		if (next === undefined) return;
		const source = await read();
		if (source.fingerprint !== seen.current) {
			useUiStore.getState().showGlobalToast(t("artifacts.editText.undoUnavailable"), undefined, "error");
			return;
		}
		await write(source, next);
		from.current = from.current.slice(0, -1);
		to.current = [...to.current, source.content];
		known.current = next;
		setContent(next);
		setReloads((count) => count + 1);
		discardUnsaved();
	}), [discardUnsaved, enqueue, read, t, write]);

	/** Resolves once every change asked for so far is saved or refused. */
	const settled = useCallback(() => work.current, []);

	return useMemo(() => ({ change, content, discardUnsaved, hold, keepUnsaved, registerHandover, setTyping, settled, shown, stepHistory, tellLost, typing, unreadable }), [change, content, discardUnsaved, hold, keepUnsaved, registerHandover, settled, shown, stepHistory, tellLost, typing, unreadable]);
}

export type ArtifactPageEdits = ReturnType<typeof useArtifactPageEdits>;

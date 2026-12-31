import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useUiStore } from "../stores/ui-store";
import { fetchArtifactSource, updateSessionArtifactFile, type ArtifactSource } from "./useSessionWorkspaceFiles";

const MAX_UNDO = 20;

function isStale(error: unknown): boolean {
	const failure = error as { cause?: { code?: string }; code?: string } | null;
	return (failure?.code ?? failure?.cause?.code) === "ARTIFACT_FILE_STALE";
}

export interface ArtifactPageChange {
	/** The source with the change in it, or null when it cannot be made there. */
	apply: (source: string) => string | null;
	/** The page already shows the change, so it is not reloaded for it. */
	shown?: () => boolean;
	/** Made on the page shown, so it is refused once that page has reloaded. */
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
	onFailed?: () => void;
	/** A failure to save is not told again: this is one more try. */
	quiet?: boolean;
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
	const [unreadable, setUnreadable] = useState(false);
	const target = `${held ?? revision}${reloads ? `#${reloads}` : ""}`;
	const [shown, setShown] = useState(target);
	// A reload would drop what is being typed: it waits for that edit to finish.
	if (!typing && shown !== target) setShown(target);

	// The fingerprint of the content the page shows.
	const seen = useRef<string | null>(null);
	// The fingerprint the next shown page will have, while the page shown is out of date.
	const nextSeen = useRef<string | null>(null);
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
	const enqueue = useCallback((step: () => Promise<void>) => {
		work.current = work.current.then(step).catch((error: unknown) => {
			useUiStore.getState().showGlobalToast(t("artifacts.editText.failed"), error instanceof Error ? error.message : undefined, "error");
		});
	}, [t]);
	const read = useCallback(() => fetchArtifactSource(sessionId, path, rawUrl, t("files.error.loadArtifact")), [path, rawUrl, sessionId, t]);
	const write = useCallback(async (source: ArtifactSource, next: string) => {
		const saved = await updateSessionArtifactFile({ content: next, expectedFileFingerprint: source.fingerprint, path, sessionId });
		written.current = saved.fileFingerprint;
		// The artifact folder's watch (artifact-file-events.ts) refreshes the file and the list for this write.
		// While the page shown is out of date, the one it reloads to is this write's.
		if (nextSeen.current === null) seen.current = saved.fileFingerprint;
		else nextSeen.current = saved.fileFingerprint;
	}, [path, sessionId]);

	/** Starts keeping the page as it is through the person's own saves. */
	const hold = useCallback(() => {
		setHeld((current) => current ?? revision);
		enqueue(async () => {
			if (seen.current !== null) return;
			try {
				const source = await read();
				seen.current = source.fingerprint;
				setContent(source.content);
			} catch {
				setUnreadable(true);
			}
		});
	}, [enqueue, read, revision]);

	useEffect(() => {
		if (held === null || held === revision) return;
		let current = true;
		enqueue(async () => {
			const source = await read();
			if (!current) return;
			if (source.fingerprint === (nextSeen.current ?? seen.current)) {
				// A read can already have the newer file the page has not loaded yet (opened again just as an agent rewrote it):
				// the page moves on to it, so it never shows another version than the one its edits go to.
				if (source.fingerprint !== written.current) setHeld(revision);
				return;
			}
			nextSeen.current = source.fingerprint;
			past.current = [];
			future.current = [];
			setContent(source.content);
			setHeld(revision);
		});
		return () => { current = false; };
	}, [enqueue, held, read, revision]);

	const change = useCallback(({ apply, shown: isShown, onPage, rebase, onSaved, onRefused, onFailed, quiet }: ArtifactPageChange) => {
		const from = generation.current;
		const refuse = () => {
			onFailed?.();
			useUiStore.getState().showGlobalToast(t("artifacts.editText.failed"), t("artifacts.editText.changedDetail"), "error");
		};
		const attempt = async (retry: boolean): Promise<void> => {
			const outdated = () => (onPage && from !== generation.current) || (nextSeen.current !== null && !rebase);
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
					setContent(source.content);
				}
			} else if (source.fingerprint !== (nextSeen.current ?? seen.current)) {
				nextSeen.current = source.fingerprint;
				past.current = [];
				future.current = [];
				setContent(source.content);
				setReloads((count) => count + 1);
				if (!rebase) return refuse();
			}
			const next = apply(source.content);
			if (next === null) return onRefused();
			try {
				await write(source, next);
			} catch (error) {
				if (retry && isStale(error)) return attempt(false);
				throw error;
			}
			past.current = [...past.current, source.content].slice(-MAX_UNDO);
			future.current = [];
			setContent(next);
			if (!isShown?.()) setReloads((count) => count + 1);
			onSaved?.();
		};
		enqueue(() => attempt(true).catch((error: unknown) => {
			onFailed?.();
			if (!quiet) throw error;
		}));
	}, [enqueue, read, t, write]);

	const stepHistory = useCallback((redo: boolean) => enqueue(async () => {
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
		setContent(next);
		setReloads((count) => count + 1);
	}), [enqueue, read, t, write]);

	/** Resolves once every change asked for so far is saved or refused. */
	const settled = useCallback(() => work.current, []);

	return useMemo(() => ({ change, content, hold, setTyping, settled, shown, stepHistory, typing, unreadable }), [change, content, hold, settled, shown, stepHistory, typing, unreadable]);
}

export type ArtifactPageEdits = ReturnType<typeof useArtifactPageEdits>;

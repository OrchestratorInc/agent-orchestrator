import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useUiStore } from "../stores/ui-store";
import { fetchArtifactSource, updateSessionArtifactFile, type ArtifactSource } from "./useSessionWorkspaceFiles";
import { workspaceQueryKeyForHost } from "./useWorkspaceQuery";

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
	onSaved?: () => void;
	onRefused: () => void;
	onFailed?: () => void;
}

/**
 * A person's changes to a local HTML artifact, written into its source one
 * after another and kept to undo. `shown` is the revision the page is at: it
 * moves on for what the page does not show yet, not for what was typed on it.
 */
export function useArtifactPageEdits({ path, rawUrl, revision, sessionId }: { path: string; rawUrl?: string; revision: string; sessionId: string }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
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
		seen.current = saved.fileFingerprint;
		void queryClient.invalidateQueries({ queryKey: ["session-artifact-file", rawUrl ?? "", sessionId, path] });
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost() });
	}, [path, queryClient, rawUrl, sessionId]);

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
			if (!current || source.fingerprint === (nextSeen.current ?? seen.current)) return;
			nextSeen.current = source.fingerprint;
			past.current = [];
			future.current = [];
			setContent(source.content);
			setHeld(revision);
		});
		return () => { current = false; };
	}, [enqueue, held, read, revision]);

	const change = useCallback(({ apply, shown: isShown, onSaved, onRefused, onFailed }: ArtifactPageChange) => {
		const from = generation.current;
		const refuse = () => {
			onFailed?.();
			useUiStore.getState().showGlobalToast(t("artifacts.editText.failed"), t("artifacts.editText.changedDetail"), "error");
		};
		const attempt = async (retry: boolean): Promise<void> => {
			if (from !== generation.current || nextSeen.current !== null) return refuse();
			const source = await read();
			if (from !== generation.current || nextSeen.current !== null) return refuse();
			if (source.fingerprint !== seen.current) {
				nextSeen.current = source.fingerprint;
				past.current = [];
				future.current = [];
				setContent(source.content);
				setReloads((count) => count + 1);
				return refuse();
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
			throw error;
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

	return useMemo(() => ({ change, content, hold, setTyping, shown, stepHistory, unreadable }), [change, content, hold, shown, stepHistory, unreadable]);
}

export type ArtifactPageEdits = ReturnType<typeof useArtifactPageEdits>;

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { applyBoardChange, readBoard, typedIn, type Board, type BoardChange } from "../lib/board-file";
import { useUiStore } from "../stores/ui-store";
import type { ArtifactPageEdits } from "./useArtifactPageEdits";

type Pending = { change: BoardChange };

/**
 * A board file to edit. What is shown is always the file with the person's
 * unsaved changes made on it, so a file the agent wrote meanwhile keeps both.
 * A change that could not be written stays shown, and is written with the next one.
 */
export function useBoardEditor({ change, content, discardUnsaved, keepUnsaved, stepHistory, tellLost }: Pick<ArtifactPageEdits, "change" | "content" | "discardUnsaved" | "keepUnsaved" | "stepHistory" | "tellLost">) {
	const { t } = useTranslation();
	const [pending, setPending] = useState<readonly Pending[]>([]);
	const failed = useRef<Pending[]>([]);
	const told = useRef(0);
	const open = useRef(false);
	const retry = useRef<() => void>(() => undefined);

	const board = useMemo<Board | null>(() => {
		if (content === null) return null;
		return readBoard(pending.reduce((source, each) => applyBoardChange(source, each.change)?.source ?? source, content));
	}, [content, pending]);

	const save = useCallback((made?: Pending) => {
		let lost: string[] = [];
		let sent: Pending[] = [];
		const waiting = () => made ? [...failed.current, made] : [...failed.current];
		const settle = (done: readonly Pending[]) => {
			failed.current = failed.current.filter((each) => !done.includes(each));
			setPending((current) => current.filter((each) => !done.includes(each)));
			useUiStore.getState().dismissGlobalToast(told.current);
		};
		const tell = () => { if (lost.length) tellLost(t("artifacts.board.changed"), undefined, lost.join("\n")); };
		change({
			rebase: "adopt",
			shown: () => true,
			quiet: true,
			apply: (source) => {
				lost = [];
				sent = waiting();
				let next = source;
				for (const each of sent) {
					const applied = applyBoardChange(next, each.change);
					if (!applied) {
						lost.push(typedIn(each.change));
						continue;
					}
					next = applied.source;
					lost.push(...applied.lost);
				}
				lost = lost.filter((text) => text.trim());
				return next === source ? null : next;
			},
			onSaved: () => {
				settle(sent);
				tell();
			},
			onRefused: () => {
				settle(sent);
				discardUnsaved();
				tell();
			},
			onFailed: (error?: unknown) => {
				const body = error instanceof Error ? error.message : undefined;
				if (!open.current) {
					const typed = waiting().map((each) => typedIn(each.change)).filter(Boolean).join("\n");
					failed.current = [];
					return tellLost(t("artifacts.editText.failed"), body, typed);
				}
				if (made) failed.current = [...failed.current, made];
				keepUnsaved();
				const ui = useUiStore.getState();
				ui.dismissGlobalToast(told.current);
				ui.showGlobalToast(t("artifacts.editText.failed"), body, { action: { label: t("files.retry"), run: () => retry.current() }, durationMs: 0, tone: "error" });
				told.current = useUiStore.getState().globalToastSequence;
			},
		});
	}, [change, discardUnsaved, keepUnsaved, t, tellLost]);

	useLayoutEffect(() => {
		retry.current = () => { if (failed.current.length) save(); };
	}, [save]);

	useEffect(() => {
		open.current = true;
		return () => {
			open.current = false;
			retry.current();
		};
	}, []);

	const commit = useCallback((edits: BoardChange) => {
		if (!edits.length) return;
		const made = { change: edits };
		setPending((current) => [...current, made]);
		save(made);
	}, [save]);

	const history = useCallback((redo: boolean) => {
		retry.current();
		stepHistory(redo);
	}, [stepHistory]);

	return useMemo(() => ({ board, commit, failed: content !== null && board === null, history }), [board, commit, content, history]);
}

export type BoardEditor = ReturnType<typeof useBoardEditor>;

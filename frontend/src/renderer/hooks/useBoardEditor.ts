import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MAX_ARTIFACT_SOURCE_BYTES } from "../lib/artifacts";
import { applyBoardChange, boardDifference, guarded, readBoard, typedIn, type Board, type BoardChange } from "../lib/board-file";
import { useUiStore } from "../stores/ui-store";
import type { ArtifactPageEdits } from "./useArtifactPageEdits";

type Pending = { change: BoardChange };
/** One step back or forward: the file as the step found it, and as it leaves it. */
type Step = { at: string; to: string };

const MAX_STEPS = 100;
const MAX_STEP_CHARACTERS = 48 * 1024 * 1024;
// Below the largest file that opens as a board, so that words can still be added to a full one.
const MAX_BOARD_CHARACTERS = MAX_ARTIFACT_SOURCE_BYTES - 512 * 1024;

function withStep(steps: readonly Step[], step: Step): Step[] {
	const kept = [...steps, step].slice(-MAX_STEPS);
	let size = 0;
	const first = kept.findLastIndex(({ at, to }) => (size += at.length + to.length) > MAX_STEP_CHARACTERS);
	return kept.slice(Math.min(first + 1, kept.length - 1));
}

/**
 * A board file to edit. What is shown is always the file with the person's
 * unsaved changes made on it, so a file the agent wrote meanwhile keeps both.
 * A change that could not be written stays shown, and is written with the next one.
 * Undo takes back the person's own steps, also once the agent has written the file.
 */
export function useBoardEditor({ change, content, discardUnsaved, keepUnsaved, registerHandover, tellLost }: Pick<ArtifactPageEdits, "change" | "content" | "discardUnsaved" | "keepUnsaved" | "registerHandover" | "tellLost">) {
	const { t } = useTranslation();
	const [pending, setPending] = useState<readonly Pending[]>([]);
	const failed = useRef<Pending[]>([]);
	const told = useRef(0);
	const open = useRef(false);
	const retry = useRef<() => void>(() => undefined);
	const past = useRef<Step[]>([]);
	const future = useRef<Step[]>([]);

	const board = useMemo<Board | null>(() => {
		if (content === null) return null;
		return readBoard(pending.reduce((source, each) => applyBoardChange(source, each.change)?.source ?? source, content));
	}, [content, pending]);
	const shown = useRef({ board, content });
	useLayoutEffect(() => { shown.current = { board, content }; }, [board, content]);

	const save = useCallback((made?: Pending) => {
		let lost: string[] = [];
		let refused = false;
		let sent: Pending[] = [];
		let step: Step | null = null;
		const waiting = () => made ? [...failed.current, made] : [...failed.current];
		const settle = (done: readonly Pending[]) => {
			failed.current = failed.current.filter((each) => !done.includes(each));
			setPending((current) => current.filter((each) => !done.includes(each)));
			useUiStore.getState().dismissGlobalToast(told.current);
		};
		const tell = () => { if (lost.length || refused) tellLost(t("artifacts.board.changed"), undefined, lost.join("\n")); };
		change({
			rebase: "adopt",
			shown: () => true,
			quiet: true,
			apply: (source) => {
				lost = [];
				refused = false;
				step = null;
				sent = waiting();
				let next = source;
				for (const each of sent) {
					const applied = applyBoardChange(next, each.change);
					if (!applied) {
						refused = true;
						lost.push(typedIn(each.change));
						continue;
					}
					next = applied.source;
					refused ||= applied.refused;
					lost.push(...applied.lost);
				}
				lost = lost.filter((text) => text.trim());
				if (next === source) return null;
				step = { at: next, to: source };
				return next;
			},
			onSaved: () => {
				if (step) past.current = withStep(past.current, step);
				future.current = [];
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

	const commits = useRef(0);
	const commit = useCallback((edits: BoardChange) => {
		if (!edits.length) return;
		const { board: on, content: file } = shown.current;
		const grows = edits.reduce((size, edit) => size + (edit.kind === "add" ? (edit.item.src?.length ?? 0) + edit.item.text.length : 0), 0);
		if (grows && (file?.length ?? 0) + grows > MAX_BOARD_CHARACTERS) return tellLost(t("artifacts.board.full"), undefined, typedIn(edits));
		commits.current += 1;
		const made = { change: on ? guarded(on, edits) : edits };
		setPending((current) => [...current, made]);
		save(made);
	}, [save, t, tellLost]);

	// What is being typed or moved right now, each of which saves itself when asked.
	const unfinished = useRef(new Set<() => void>());
	const onHandover = useCallback((finish: () => void) => {
		unfinished.current.add(finish);
		return () => {
			unfinished.current.delete(finish);
			finish();
		};
	}, []);

	useEffect(() => {
		open.current = true;
		const unregister = registerHandover(() => {
			const before = commits.current;
			for (const finish of Array.from(unfinished.current)) finish();
			// A change handed over takes along those that could not be written before it.
			if (commits.current === before) retry.current();
		});
		return () => {
			open.current = false;
			unregister();
		};
	}, [registerHandover]);

	const history = useCallback((redo: boolean) => {
		retry.current();
		const [from, to] = redo ? [future, past] : [past, future];
		let step: Step | undefined;
		let made: Step | null = null;
		change({
			rebase: "adopt",
			shown: () => true,
			quiet: true,
			apply: (source) => {
				made = null;
				step = from.current.at(-1);
				if (!step) return null;
				const difference = source === step.at ? null : boardDifference(step.at, step.to);
				const next = source === step.at ? step.to : difference && applyBoardChange(source, difference)?.source;
				if (!next || next === source) return null;
				made = { at: next, to: source };
				return next;
			},
			onSaved: () => {
				from.current = from.current.filter((each) => each !== step);
				if (made) to.current = withStep(to.current, made);
			},
			onRefused: () => {
				if (!step) return;
				from.current = from.current.filter((each) => each !== step);
				useUiStore.getState().showGlobalToast(t("artifacts.editText.undoUnavailable"), undefined, "error");
			},
			onFailed: (error?: unknown) => useUiStore.getState().showGlobalToast(t("artifacts.editText.failed"), error instanceof Error ? error.message : undefined, "error"),
		});
	}, [change, t]);

	return useMemo(() => ({ board, commit, failed: content !== null && board === null, history, onHandover }), [board, commit, content, history, onHandover]);
}

export type BoardEditor = ReturnType<typeof useBoardEditor>;

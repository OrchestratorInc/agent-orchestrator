import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Check, CircleAlert, Loader2 } from "@/components/app-icons";
import { MOVE_STEPS } from "../hooks/useSessionMove";
import { MoveError, type MoveHereResult, type MoveStep } from "../lib/move-session";
import { formatBytes } from "./ReadOnlyFileView";

/** A move's steps; finished is set once the session runs at its destination. */
export function MoveStepList({ steps = MOVE_STEPS, step, error, finished, lastFailed, artifactsProgress, label }: {
	steps?: MoveStep[];
	step: MoveStep;
	error?: Error;
	finished: boolean;
	lastFailed: boolean;
	artifactsProgress?: { doneBytes: number; totalBytes: number };
	label: (step: MoveStep) => string;
}) {
	const { t } = useTranslation();
	const current = steps.indexOf(step);
	const stepState = (candidate: MoveStep): "done" | "running" | "failed" | "pending" => {
		const index = steps.indexOf(candidate);
		if (error instanceof MoveError && error.step === candidate) return "failed";
		if (finished && candidate === "complete" && lastFailed) return "failed";
		if (index < current || (finished && index <= current)) return "done";
		return index === current && !error ? "running" : "pending";
	};
	return (
		<ol className="flex flex-col gap-2" aria-live="polite">
			{steps.map((candidate) => {
				const state = stepState(candidate);
				return (
					<li key={candidate} className="flex items-center gap-2.5 text-sm">
						{state === "done" ? (
							<Check className="size-icon-sm text-success" aria-hidden="true" />
						) : state === "running" ? (
							<Loader2 className="size-icon-sm animate-spin text-muted-foreground" aria-hidden="true" />
						) : state === "failed" ? (
							<CircleAlert className="size-icon-sm text-destructive" aria-hidden="true" />
						) : (
							<span className="size-icon-sm" aria-hidden="true" />
						)}
						<span className={state === "pending" ? "text-settings-muted" : "text-settings-label"}>{label(candidate)}</span>
						{candidate === "artifacts" && state === "running" && artifactsProgress?.totalBytes ? (
							// Read out once per step, not at every chunk.
							<span aria-live="off" className="text-settings-muted tabular-nums">
								{t("move.artifactsProgress", { done: formatBytes(artifactsProgress.doneBytes), total: formatBytes(artifactsProgress.totalBytes) })}
							</span>
						) : null}
					</li>
				);
			})}
		</ol>
	);
}

/**
 * The line under a failed move's error that says where the session stands.
 * Nothing is claimed for a failure that is not a MoveError, and a MoveError
 * whose message already says what to do (Try again finishes the move, or
 * check the session) gets no line that could contradict it.
 */
export function moveFailureNote(error: Error, notes: { unknown: string; notRolledBack: string; resumed: string; rolledBack: string }) {
	const note = !(error instanceof MoveError)
		? notes.unknown
		: error.followUp
			? undefined
			: !error.rolledBack
				? notes.notRolledBack
				: error.pushed
					? notes.resumed
					: notes.rolledBack;
	return note ? <p className="text-settings-muted">{note}</p> : null;
}

/** Why Cloud kept its copy of a session that runs here now; none when it ended there. */
export function keptInCloudNotes(t: TFunction, moved: MoveHereResult): string[] {
	const files = moved.artifactsLeft?.paths ?? [];
	return [
		...(moved.copyInUse ? [t("moveHere.keptInUse")] : moved.keptInCloud ? [t("moveHere.doneKeptInCloud")] : []),
		...(moved.artifactsLeft ? [
			t("moveHere.artifactsLeft", { count: moved.artifactsLeft.files, size: formatBytes(moved.artifactsLeft.bytes) }),
			files.slice(0, 5).join(", ") + (files.length > 5 ? ", …" : ""),
		] : []),
		...(moved.artifactsUnconfirmed ? [t("moveHere.artifactsUnconfirmed")] : []),
		...(moved.artifactsUnlisted ? [t("moveHere.artifactsUnlisted")] : []),
	];
}

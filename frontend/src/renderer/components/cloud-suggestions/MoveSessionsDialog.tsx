import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Check, Circle, CircleAlert, Loader2 } from "@/components/app-icons";
import { useSessionMove, type MoveAccess, type SessionMove } from "../../hooks/useSessionMove";
import { workspaceQueryOptions } from "../../hooks/useWorkspaceQuery";
import { emitSuggestionEvent } from "../../lib/cloud-suggestions/emit";
import { canMoveToCloud } from "../../lib/cloud-suggestions/hooks";
import { useCloudSuggestionsStore, type BatchMoveRequest } from "../../lib/cloud-suggestions/store";
import { moveErrorText } from "../../lib/cloud-move-state";
import { MoveError } from "../../lib/move-session";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession, WorkspaceSummary } from "../../types/workspace";
import { MoveCloudAccess } from "../MoveCloudAccess";
import { MoveWarnings } from "../MoveWarnings";
import { formatBytes } from "../ReadOnlyFileView";
import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "../ui/dialog";

type RowStatus = "checking" | "unavailable" | "ready" | "moving" | "moved" | "failed";

interface RowState {
	status: RowStatus;
	changes: number;
	untracked: number;
	withheld: number;
	artifactFiles: number;
	artifactBytes: number;
	/** Files from outside the worktree the move copies, as the session's own dialog ticks them by default. */
	localFiles: number;
	/** What this session's move needs first (sign in, GitHub access), asked for once above the rows. */
	access?: MoveAccess;
	/** The repository (owner/name) the access is for. */
	repo?: string;
	/** Moved, but finishing the session here failed (MoveResult.completeError). */
	completeFailed?: boolean;
	/** Moved, but leaving something behind it said would move (MoveResult.warnings). */
	warned?: boolean;
}

function rowStatus(move: SessionMove): RowStatus {
	if (move.result) return "moved";
	if (move.error) return "failed";
	if (move.moving) return "moving";
	if (move.loading) return "checking";
	return move.target ? "ready" : "unavailable";
}

/**
 * Moves several local sessions to Orchestrator Cloud together (Run N in
 * cloud, Move N). Each row runs the same checks and the same move as the
 * single-session dialog (useSessionMove); the sessions move one after another
 * so a failure is reported on its own row and the rest still move. Mounted
 * once, by CloudSuggestionsHost.
 */
export function MoveSessionsDialog() {
	const request = useCloudSuggestionsStore((state) => state.batchMove);
	if (!request) return null;
	return <MoveSessionsDialogBody key={request.sessionIds.join(",")} request={request} />;
}

function MoveSessionsDialogBody({ request }: { request: BatchMoveRequest }) {
	const { t } = useTranslation();
	const close = useCloudSuggestionsStore((state) => state.closeBatchMove);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const local = useQuery(workspaceQueryOptions);
	// The sessions as they were when the dialog opened; one that moved away meanwhile stays listed with its outcome.
	const [sessions] = useState<WorkspaceSession[]>(() => resolveSessions(local.data, request.sessionIds));
	const moves = useRef(new Map<string, SessionMove>());
	const [rows, setRows] = useState<Record<string, RowState>>({});
	const [running, setRunning] = useState(false);
	const [finished, setFinished] = useState(false);
	// The suggestion counts as accepted once, at the first move that lands; Try again does not count it again.
	const accepted = useRef(false);

	const register = useCallback((id: string, move: SessionMove, state: RowState) => {
		moves.current.set(id, move);
		setRows((current) => {
			const previous = current[id];
			if (previous && previous.status === state.status && previous.changes === state.changes && previous.untracked === state.untracked && previous.withheld === state.withheld &&
				previous.artifactFiles === state.artifactFiles && previous.artifactBytes === state.artifactBytes && previous.localFiles === state.localFiles &&
				previous.access === state.access && previous.repo === state.repo && previous.completeFailed === state.completeFailed &&
				previous.warned === state.warned) return current;
			return { ...current, [id]: state };
		});
	}, []);

	const states = sessions.map((session) => rows[session.id]);
	const ready = sessions.filter((session) => rows[session.id]?.status === "ready" || rows[session.id]?.status === "failed");
	const checking = states.some((state) => !state || state.status === "checking");
	const movedCount = states.filter((state) => state?.status === "moved").length;
	const failedCount = states.filter((state) => state?.status === "failed").length;
	const anyChanges = states.some((state) => (state?.changes ?? 0) > 0);
	const anyWithheld = states.some((state) => (state?.withheld ?? 0) > 0);
	const movable = states.filter((state) => state?.status === "ready" || state?.status === "moving");
	const artifactFiles = movable.reduce((sum, state) => sum + (state?.artifactFiles ?? 0), 0);
	const artifactBytes = movable.reduce((sum, state) => sum + (state?.artifactBytes ?? 0), 0);
	const localFiles = movable.reduce((sum, state) => sum + (state?.localFiles ?? 0), 0);
	const anyUntracked = states.some((state) => (state?.untracked ?? 0) > 0);
	// Signing in comes first and covers every row; then GitHub access, for each repository that needs it.
	const access: MoveAccess | undefined = states.some((state) => state?.access === "sign_in")
		? "sign_in"
		: states.some((state) => state?.access === "github") ? "github" : undefined;
	// Rows that could move when the move started: those moved or ready, never the unavailable ones.
	const movableCount = states.filter((state) => state !== undefined && state.status !== "unavailable" && state.status !== "checking").length;
	const accessRepos = [...new Set(states.flatMap((state) => (state?.access === "github" && state.repo ? [state.repo] : [])))];

	const start = async () => {
		setRunning(true);
		let moved = movedCount;
		// A session that runs in Cloud but whose copy here could not be finished:
		// the dialog stays open to say so (as the single move does), and the
		// recovery the move queued finishes it later.
		let incomplete = states.some((state) => state?.completeFailed || state?.warned);
		// Sessions of one repository share its Cloud project: the first move
		// creates it when Cloud has none, and the rest move into it.
		const createdProjects = new Map<string, string>();
		for (const session of ready) {
			const move = moves.current.get(session.id);
			if (!move) continue;
			const result = await move.start({ projectId: move.repo ? createdProjects.get(move.repo) : undefined });
			const created = result?.projectId ?? move.createdProjectId();
			if (move.repo && created && !move.project) createdProjects.set(move.repo, created);
			if (result) moved += 1;
			// Something left behind (a transcript, a sidecar) is said on its row, as
			// the single move says it, so the dialog stays open to show it.
			if (result?.completeError || (result?.warnings?.length ?? 0) > 0) incomplete = true;
		}
		setRunning(false);
		setFinished(true);
		// Only the sessions that could move count: one that was never movable
		// (said why on its row) does not make the batch partial. One waiting on a
		// sign-in or GitHub keeps the dialog open so it can still move.
		const total = movableCount;
		const suggestion = request.suggestion;
		if (moved > 0 && suggestion && !accepted.current) {
			accepted.current = true;
			const store = useCloudSuggestionsStore.getState();
			emitSuggestionEvent("accepted", suggestion, request.surface, store.signals, { result: moved === total ? "moved" : "partial" });
			store.answer(suggestion, "accepted", Date.now(), 0);
		}
		if (moved === total && !incomplete && !access) {
			close();
			showGlobalToast(t("cloudSuggest.batch.done", { count: moved }), undefined, { tone: "success" });
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !running && close()}>
			<DialogContent
				className={settingsDialogContentClass}
				data-testid="move-sessions-dialog"
				// The footer always holds the way out (Cancel, then Close), so no corner ✕ (DESIGN.md, modal composition).
				showCloseButton={false}
				onEscapeKeyDown={(event) => running && event.preventDefault()}
				onInteractOutside={(event) => running && event.preventDefault()}
			>
				<div className={cn(settingsDialogHeaderClass, "py-4")}>
					<DialogTitle>{t("cloudSuggest.batch.title", { count: sessions.length })}</DialogTitle>
				</div>
				<div className={cn(settingsDialogBodyClass, "gap-3 pt-4")}>
					{/* Kept after a partial batch: the sessions still waiting on it can move once it is done. */}
					{access && !running ? <MoveCloudAccess access={access} repos={accessRepos} /> : null}
					<ul className="flex flex-col divide-y divide-border" aria-label={t("cloudSuggest.batch.sessions")}>
						{sessions.map((session) => (
							<BatchMoveRow key={session.id} session={session} onState={register} />
						))}
					</ul>
					{!finished ? (
						<>
							<p className="text-sm text-settings-muted">
								{anyChanges ? t("cloudSuggest.batch.consequence") : t("cloudSuggest.batch.consequenceClean")}
							</p>
							{anyUntracked ? <p className="text-sm text-warning">{t("move.untrackedNote")}</p> : null}
							{anyWithheld ? <p className="text-sm text-settings-muted">{t("cloudSuggest.batch.withheld")}</p> : null}
							{artifactFiles > 0 ? <p className="text-sm text-warning">{t("move.noteArtifacts", { count: artifactFiles, size: formatBytes(artifactBytes) })}</p> : null}
							{localFiles > 0 ? <p className="text-sm text-muted-foreground" data-testid="move-sessions-local-files">{t("cloudSuggest.batch.localFiles", { number: localFiles })}</p> : null}
						</>
					) : failedCount > 0 ? (
						<p role="alert" className="text-sm text-settings-label">
							{t("cloudSuggest.batch.partial", { moved: movedCount, total: movableCount })}
						</p>
					) : null}
				</div>
				<div className={cn(settingsDialogFooterClass, "py-4")}>
					{finished && ready.length === 0 ? (
						<Button type="button" variant="primary" onClick={close}>
							{t("cloudSuggest.batch.close")}
						</Button>
					) : (
						<>
							<Button type="button" variant="secondary" onClick={close} disabled={running}>
								{finished ? t("cloudSuggest.batch.close") : t("confirm.cancel")}
							</Button>
							<Button loading={running} loadingLabel={t("move.moving")} type="button" variant="primary" onClick={() => void start()} disabled={checking || ready.length === 0} data-testid="move-sessions-submit">
								{/* The title says how many; the button says what it does, as the single move does. */}
								{failedCount > 0 ? t("move.retry") : t("move.submit")}
							</Button>
						</>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

function resolveSessions(workspaces: readonly WorkspaceSummary[] | undefined, ids: readonly string[]): WorkspaceSession[] {
	const byId = new Map<string, WorkspaceSession>();
	for (const workspace of workspaces ?? []) for (const session of workspace.sessions) byId.set(session.id, session);
	return ids.map((id) => byId.get(id)).filter((session): session is WorkspaceSession => session !== undefined && canMoveToCloud(session));
}

/** One session in the batch: its branch, what it would push, and how its move went. */
function BatchMoveRow({ session, onState }: { session: WorkspaceSession; onState: (id: string, move: SessionMove, state: RowState) => void }) {
	const { t } = useTranslation();
	const move = useSessionMove(session);
	const status = rowStatus(move);
	const changes = move.changes.length;
	const untracked = move.changes.filter((change) => change.untracked).length;
	const withheld = move.withheld.length;
	// Only the files that stay: the rest are copied with their session.
	const artifactFiles = move.copiesArtifacts ? 0 : (move.artifacts?.files ?? 0);
	const artifactBytes = move.copiesArtifacts ? 0 : (move.artifacts?.bytes ?? 0);
	const localFiles = move.localSelected.size;
	const access = status === "unavailable" ? move.access : undefined;
	const repo = move.repo ? move.repo.split("/").slice(1).join("/") : undefined;
	const completeFailed = Boolean(move.result?.completeError);
	const warned = (move.result?.warnings?.length ?? 0) > 0;
	useEffect(() => {
		onState(session.id, move, { status, changes, untracked, withheld, artifactFiles, artifactBytes, localFiles, access, repo, completeFailed, warned });
	});
	const working = session.activity?.state === "active" || session.activity?.state === "blocked";
	const detail =
		status === "checking"
			? t("move.loading")
			: status === "unavailable"
				// Signing in or connecting GitHub is asked for once, above the rows.
				? access ? t("move.waitingForAccess") : move.unavailable ?? ""
				: status === "moving"
					? move.step
						? move.step === "project"
							? t("move.step.project", { repo: move.repo.split("/").slice(1).join("/") })
							: move.step === "clone"
								? t("move.moving")
								: t(`move.step.${move.step}`, { branch: move.branch })
						: t("move.moving")
					: status === "moved"
						? completeFailed ? t("move.completeFailed") : t("move.done")
						: status === "failed" && move.error
							? (move.error instanceof MoveError && moveErrorText(move.error.code)) || move.error.message
							: [changes > 0 ? t("cloudSuggest.batch.uncommitted", { count: changes }) : t("cloudSuggest.batch.clean"), working ? t("move.agentWorking") : ""]
								.filter(Boolean)
								.join(" · ");
	return (
		<li className="flex items-start gap-2.5 py-2 text-sm" data-move-row={session.id} data-move-status={status}>
			<span className="mt-0.5 grid size-icon-sm shrink-0 place-items-center" aria-hidden="true">
				{status === "checking" || status === "moving" ? (
					<Loader2 className="size-icon-sm animate-spin text-muted-foreground" />
				) : status === "moved" ? (
					<Check className="size-icon-sm text-success" />
				) : status === "failed" ? (
					<CircleAlert className="size-icon-sm text-destructive" />
				) : status === "unavailable" ? (
					<CircleAlert className="size-icon-sm text-muted-foreground" />
				) : (
					// Ready: a hollow muted ring holds the status slot until the move starts.
					<Circle className="size-icon-sm text-passive" />
				)}
			</span>
			<span className="min-w-0 flex-1">
				<span className="block truncate text-settings-label">{session.title}</span>
				<span
					className={cn("block text-xs", status === "failed" ? "text-destructive" : completeFailed ? "text-warning" : "text-settings-muted")}
					role={status === "failed" || completeFailed ? "alert" : undefined}
				>
					{detail}
				</span>
				{status === "moved" ? <MoveWarnings sessionId={session.id} warnings={move.result?.warnings} /> : null}
			</span>
			{move.branch ? <span className="min-w-0 max-w-[40%] shrink truncate font-mono text-xs text-settings-muted">{move.branch}</span> : null}
		</li>
	);
}

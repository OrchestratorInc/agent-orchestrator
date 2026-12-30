import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Check, Circle, CircleAlert, Loader2 } from "@/components/app-icons";
import { useCloudBilling } from "../../hooks/useCloudBilling";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import type { EndedMove } from "../../hooks/useMoveCancel";
import { useMoveHere } from "../../hooks/useMoveHere";
import { handOverIntake, pauseIntake, readIntake, restoreIntake, setIntake, type Intake, type ProjectRef } from "../../hooks/useMoveSession";
import type { MoveProgressText } from "../../hooks/useMoveProgress";
import { useSessionMove, type MoveAccess } from "../../hooks/useSessionMove";
import { cloudSessionsQueryKey, useCloudSessionsQuery, useWorkspaceQuery, workspaceQueryKeyForHost, workspaceQueryOptions } from "../../hooks/useWorkspaceQuery";
import { closeCliMove, MOVE_CANCELLED, reportCliMove, useCliMoves, type CliMoveStatus } from "../../hooks/useCliMoves";
import { emitSuggestionEvent } from "../../lib/cloud-suggestions/emit";
import { canMoveOrchestratorToCloud, canMoveToCloud } from "../../lib/cloud-suggestions/hooks";
import { useCloudSuggestionsStore, type BatchMoveRequest } from "../../lib/cloud-suggestions/store";
import { moveErrorText } from "../../lib/cloud-move-state";
import { cancelText } from "../../lib/move-finish";
import { midTurn } from "../../lib/move-runner";
import { MOVE_LOOSE_FILES, MoveError } from "../../lib/move-session";
import { LOCAL_HOST } from "../../lib/hosts";
import { useNavigateToSession } from "../../lib/navigate-to-session";
import { planRefusal } from "../../lib/plan-usage";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { CLOUD_PROJECT_KIND, isOrchestratorSession, sessionIsActive, type WorkspaceSession, type WorkspaceSummary } from "../../types/workspace";
import { MoveCloudAccess } from "../MoveCloudAccess";
import { LooseFileList, movedHereNotes } from "../MoveSessionDialog";
import { MoveWarnings, moveWarningText } from "../MoveWarnings";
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
	/** What this session's move needs first (sign in, GitHub access), asked for once above the rows. */
	access?: MoveAccess;
	/** The repositories (owner/name) the access is for, one per line. */
	repos?: string;
	/** Moved, but finishing the session here failed (MoveResult.completeError). */
	completeFailed?: boolean;
	/** Moved, but leaving something behind it said would move (MoveResult.warnings). */
	warned?: boolean;
	canCancel: boolean;
	cancelTooLate: boolean;
}

/** One row's move, to Orchestrator Cloud or to this computer. */
interface RowMove {
	moving: boolean;
	repo: string;
	/** Where the session goes, once known. */
	projectId?: string;
	start: (options: { projectId?: string }) => Promise<{ projectId: string; sessionId: string; notes: string[] } | undefined>;
	cancel: () => Promise<EndedMove | undefined>;
	createdProjectId: () => string | undefined;
	/** Why the session cannot move, or did not. */
	problem?: string;
	/** Files only the Cloud session has, which a move here deletes with it. */
	looseFiles?: string[];
}

function rowStatus(move: { result?: unknown; error?: unknown; moving: boolean; loading: boolean }, ready: boolean): RowStatus {
	if (move.result) return "moved";
	if (move.error) return "failed";
	if (move.moving) return "moving";
	if (move.loading) return "checking";
	return ready ? "ready" : "unavailable";
}

/**
 * Moves several local sessions to Orchestrator Cloud together (Run N in
 * cloud, Move N). Each row runs the same checks and the same move as the
 * single-session dialog (useSessionMove); the sessions move one after another
 * so a failure is reported on its own row and the rest still move. A project
 * moves with its orchestrator first, to Orchestrator Cloud or back, and stops
 * at the first failure. Mounted once, beside the shell.
 */
export function MoveSessionsDialog() {
	const batch = useCloudSuggestionsStore((state) => state.batchMove);
	const target = useUiStore((state) => state.moveSessionTarget);
	const request = batch ?? (target && isOrchestratorSession(target) && !target.hostId
		? { sessionIds: [], project: { id: target.workspaceId, name: target.workspaceName, cloudOrgId: target.cloud?.orgId }, surface: "session_header" as const }
		: undefined);
	const cli = useCloudSuggestionsStore((state) => state.cliMove);
	useCliMoves();
	return (
		<>
			{cli ? <MoveSessionsDialogBody key={cli.cli?.id} request={cli} /> : null}
			{request ? <MoveSessionsDialogBody key={request.project ? `${request.project.cloudOrgId ?? ""}/${request.project.id}` : request.sessionIds.join(",")} request={request} /> : null}
		</>
	);
}

function closeDialog() {
	useCloudSuggestionsStore.getState().closeBatchMove();
	const target = useUiStore.getState().moveSessionTarget;
	if (target && isOrchestratorSession(target)) useUiStore.getState().closeMoveSession();
}

function MoveSessionsDialogBody({ request }: { request: BatchMoveRequest }) {
	const { t } = useTranslation();
	const close = closeDialog;
	const { project, cli } = request;
	/** One after another until one does not move, instead of each on its own. */
	const strict = project !== undefined || cli !== undefined;
	const navigateToSession = useNavigateToSession();
	const projectMove = useProjectMove(request);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const local = useQuery(workspaceQueryOptions);
	// The sessions as they were when the dialog opened; one that moved away meanwhile stays listed with its outcome.
	const [resolved] = useState<WorkspaceSession[]>(() => resolveSessions(local.data, request.sessionIds));
	const sessions = strict ? projectMove.sessions : resolved;
	const moves = useRef(new Map<string, RowMove>());
	const statuses = useRef(new Map<string, RowStatus>());
	const [rows, setRows] = useState<Record<string, RowState>>({});
	const [running, setRunning] = useState(false);
	const [finished, setFinished] = useState(false);
	/** How many sessions the running batch still has to start. */
	const [waiting, setWaiting] = useState(0);
	const [cancelling, setCancelling] = useState(false);
	const stopped = useRef(false);
	/** What became of the moves cancelled here, for their rows. */
	const [cancelled, setCancelled] = useState<Record<string, ReturnType<typeof cancelText>>>({});
	// The suggestion counts as accepted once, at the first move that lands; Try again does not count it again.
	const accepted = useRef(false);

	const [failure, setFailure] = useState<string>();
	const cancelRun = useRef<Promise<EndedMove | undefined>>(undefined);
	const first = useRef<{ projectId: string; sessionId: string }>(undefined);

	const register = useCallback((id: string, move: RowMove, state: RowState) => {
		moves.current.set(id, move);
		statuses.current.set(id, state.status);
		setRows((current) => {
			const previous = current[id];
			if (previous && previous.status === state.status && previous.changes === state.changes && previous.untracked === state.untracked && previous.withheld === state.withheld &&
				previous.artifactFiles === state.artifactFiles && previous.artifactBytes === state.artifactBytes &&
				previous.access === state.access && previous.repos === state.repos && previous.completeFailed === state.completeFailed &&
				previous.warned === state.warned && previous.canCancel === state.canCancel && previous.cancelTooLate === state.cancelTooLate) return current;
			return { ...current, [id]: state };
		});
	}, []);

	const states = sessions.map((session) => rows[session.id]);
	const ready = sessions.filter((session) => rows[session.id]?.status === "ready" || rows[session.id]?.status === "failed");
	const checking = projectMove.loading || states.some((state) => !state || state.status === "checking");
	// A project moves whole or not at all: whatever stops one session stops it before it starts.
	const blocked = strict && states.some((state) => state?.status === "unavailable");
	const planProblem = running || finished ? undefined : projectMove.planProblem(ready.length);
	const canStart = !checking && !blocked && !planProblem && (ready.length > 0 || (project !== undefined && (finished || projectMove.intakePending)));
	const movedCount = states.filter((state) => state?.status === "moved").length;
	const failedCount = states.filter((state) => state?.status === "failed").length;
	const anyChanges = states.some((state) => (state?.changes ?? 0) > 0);
	const anyWithheld = states.some((state) => (state?.withheld ?? 0) > 0);
	const movable = states.filter((state) => state?.status === "ready" || state?.status === "moving");
	const artifactFiles = movable.reduce((sum, state) => sum + (state?.artifactFiles ?? 0), 0);
	const artifactBytes = movable.reduce((sum, state) => sum + (state?.artifactBytes ?? 0), 0);
	const anyUntracked = states.some((state) => (state?.untracked ?? 0) > 0);
	// Signing in comes first and covers every row; then GitHub access, for each repository that needs it.
	const access: MoveAccess | undefined = states.some((state) => state?.access === "sign_in")
		? "sign_in"
		: states.some((state) => state?.access === "github") ? "github" : undefined;
	// Rows that could move when the move started: those moved or ready, never the unavailable ones.
	const movableCount = states.filter((state) => state !== undefined && state.status !== "unavailable" && state.status !== "checking").length;
	const accessRepos = [...new Set(states.flatMap((state) => (state?.access === "github" && state.repos ? state.repos.split("\n") : [])))];
	const current = states.find((state) => state?.status === "moving");
	const canCancel = !current || current.canCancel;
	// While others wait, Cancel still keeps them here.
	const tooLate = canCancel && waiting === 0 && current?.cancelTooLate === true;

	/** Cancels the running move and starts none of the waiting ones; what moved stays moved. */
	const cancel = async () => {
		if (!running) return close();
		stopped.current = true;
		setCancelling(true);
		const session = sessions.find((candidate) => moves.current.get(candidate.id)?.moving);
		cancelRun.current = session && moves.current.get(session.id)?.cancel();
		const ended = await cancelRun.current;
		if (session && ended) setCancelled((notes) => ({ ...notes, [session.id]: cancelText(ended.move, ended.outcome) }));
	};

	/** Moves a project's sessions, each one started meanwhile too, then its issue intake. */
	const startStrict = async () => {
		stopped.current = false;
		setCancelled({});
		setFailure(undefined);
		setRunning(true);
		setFinished(false);
		cancelRun.current = undefined;
		projectMove.freeze();
		const before = states.filter((state) => state?.status === "moved").length;
		const notes: string[] = [];
		let moved = before;
		let left = states.some((state) => state?.completeFailed || state?.warned);
		let destination = first.current?.projectId ?? cli?.projectId ?? projectMove.destination ?? sessions.map((session) => moves.current.get(session.id)?.projectId).find(Boolean);
		const tell = (status: Pick<CliMoveStatus, "state"> & Partial<CliMoveStatus>) =>
			reportCliMove(cli, { moved, total: projectMove.current().length, ...first.current, ...(notes.length ? { warnings: notes } : {}), ...status });
		const end = async (problem?: string, code?: string, title?: string) => {
			if (cli) {
				await tell({ state: "failed", error: problem, code });
				if (code !== MOVE_CANCELLED) showGlobalToast(t("moveSession.toastFailed", { title: title ?? project?.name ?? sessions[0]?.title }), problem, "error");
				return closeCliMove(cli.id);
			}
			setFailure(title ? undefined : problem);
			setRunning(false);
			setCancelling(false);
			setFinished(true);
		};
		const intake = await projectMove.pauseIntake(destination);
		if (intake === null) return end(t("moveProject.intakeNotPaused", { host: projectMove.source }));
		const attempted = new Set<string>();
		const toMove = () => projectMove.current().filter((session) => !attempted.has(session.id) && statuses.current.get(session.id) !== "moved");
		for (;;) {
			const waitingSessions = toMove();
			const session = waitingSessions[0];
			if (stopped.current) break;
			if (!session) {
				await projectMove.refresh();
				if (toMove().length > 0) continue;
				break;
			}
			attempted.add(session.id);
			setWaiting(waitingSessions.length - 1);
			if (cli?.waitForSessionId === session.id && midTurn(projectMove.live(session.id) ?? session)) {
				await tell({ state: "waiting", current: session.title });
				while (!stopped.current && midTurn(projectMove.live(session.id) ?? session)) await tick();
			}
			while (!stopped.current && (statuses.current.get(session.id) ?? "checking") === "checking") await tick();
			if (stopped.current) break;
			void tell({ state: "moving", current: session.title });
			const move = () => moves.current.get(session.id);
			const loose = cli && move()?.looseFiles;
			const result = loose?.length ? undefined : await move()?.start({ projectId: destination });
			destination ??= result?.projectId ?? move()?.createdProjectId();
			if (!result) {
				const ended = await (cancelRun.current as Promise<EndedMove | undefined> | undefined);
				await tick();
				await projectMove.restoreIntake(destination, intake);
				if (ended) return end(cancelText(ended.move, ended.outcome).title, MOVE_CANCELLED, session.title);
				return loose?.length ? end(`${t("moveHere.looseFiles", { count: loose.length })} ${loose.join(", ")}`, MOVE_LOOSE_FILES, session.title) : end(move()?.problem, undefined, session.title);
			}
			first.current ??= { projectId: result.projectId, sessionId: result.sessionId };
			moved += 1;
			left ||= result.notes.length > 0;
			notes.push(...result.notes);
		}
		if (stopped.current && moved < projectMove.current().length) {
			await projectMove.restoreIntake(destination, intake);
			return end(undefined, MOVE_CANCELLED);
		}
		const intakeMoved = !intake || (destination !== undefined && await projectMove.handOverIntake(destination, intake));
		const note = !intakeMoved ? t("moveProject.intakeFailed", { host: projectMove.host }) : intake ? t("moveProject.intakeMoved", { host: projectMove.host }) : undefined;
		const done = project ? t("moveProject.done", { project: project.name, host: projectMove.host }) : t("moveSession.toastDone", { host: projectMove.host });
		if (cli) {
			await tell({ state: "done", ...(intake ? { intake: intakeMoved ? "moved" as const : "failed" as const } : {}) });
			closeCliMove(cli.id);
			return showGlobalToast(done, [note, ...notes].filter(Boolean).join("\n") || sessions[0]?.title, { tone: intakeMoved ? "success" : "error" });
		}
		if (left || !intakeMoved) {
			if (note && intakeMoved) showGlobalToast(note);
			return end(intakeMoved ? undefined : note);
		}
		close();
		if (first.current) navigateToSession(first.current.projectId, first.current.sessionId);
		showGlobalToast(done, note, { tone: "success" });
	};

	const start = async () => {
		if (strict) return startStrict();
		stopped.current = false;
		setCancelled({});
		setRunning(true);
		let moved = movedCount;
		// A session that runs in Cloud but whose copy here could not be finished:
		// the dialog stays open to say so (as the single move does), and the
		// recovery the move queued finishes it later.
		let incomplete = states.some((state) => state?.completeFailed || state?.warned);
		// Sessions of one repository share its Cloud project: the first move
		// creates it when Cloud has none, and the rest move into it.
		const createdProjects = new Map<string, string>();
		for (const [index, session] of ready.entries()) {
			const move = moves.current.get(session.id);
			if (stopped.current) break;
			if (!move) continue;
			setWaiting(ready.length - index - 1);
			const result = await move.start({ projectId: move.repo ? createdProjects.get(move.repo) : undefined });
			const created = result?.projectId ?? move.createdProjectId();
			if (move.repo && created && !move.projectId) createdProjects.set(move.repo, created);
			if (result) moved += 1;
			// Something left behind (a transcript, a sidecar) is said on its row, as
			// the single move says it, so the dialog stays open to show it.
			if (result?.notes.length) incomplete = true;
		}
		setRunning(false);
		setCancelling(false);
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

	const begun = useRef(false);
	useEffect(() => {
		if (!cli) return;
		if (begun.current) {
			if (cli.cancelled && running && !stopped.current) void cancel();
			return;
		}
		if (checking && !cli.cancelled) return;
		begun.current = true;
		if (canStart && !cli.cancelled) return void startStrict();
		const problem = planProblem ?? sessions.map((session) => (rows[session.id]?.status === "unavailable" ? moves.current.get(session.id)?.problem : undefined)).find(Boolean) ?? "it has no session here that can move";
		void reportCliMove(cli, { state: "failed", moved: 0, total: sessions.length, ...(cli.cancelled ? { code: MOVE_CANCELLED } : { error: problem }) }).then(() => closeCliMove(cli.id));
	});

	const list = (
		<ul className="flex flex-col divide-y divide-border" aria-label={t("cloudSuggest.batch.sessions")}>
			{sessions.map((session) => (
				session.cloud
					? <MoveHereRow key={session.id} session={session} orgId={session.cloud.orgId} intoProjectId={cli?.projectId} cancelled={cancelled[session.id]} onState={register} />
					: <MoveToCloudRow key={session.id} session={session} cancelled={cancelled[session.id]} onState={register} />
			))}
		</ul>
	);
	// Runs without the dialog, so a command never covers what the person is doing.
	if (cli) return <div hidden>{list}</div>;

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
					<DialogTitle>{project ? t("moveProject.confirmTitle", { project: project.name, host: projectMove.host }) : t("cloudSuggest.batch.title", { count: sessions.length })}</DialogTitle>
				</div>
				<div className={cn(settingsDialogBodyClass, "gap-3 pt-4")}>
					{/* Kept after a partial batch: the sessions still waiting on it can move once it is done. */}
					{access && !running ? <MoveCloudAccess access={access} repos={accessRepos} /> : null}
					{project && !finished ? <p className="text-sm text-settings-label">{t("moveProject.confirmBody")}</p> : null}
					{list}
					{!finished ? (
						<>
							<p className="text-sm text-settings-muted">
								{project?.cloudOrgId ? t("cloudSuggest.batch.consequenceHere") : anyChanges ? t("cloudSuggest.batch.consequence") : t("cloudSuggest.batch.consequenceClean")}
							</p>
							{anyUntracked ? <p className="text-sm text-warning">{t("move.untrackedNote")}</p> : null}
							{anyWithheld ? <p className="text-sm text-settings-muted">{t("cloudSuggest.batch.withheld")}</p> : null}
							{artifactFiles > 0 ? <p className="text-sm text-warning">{t("move.noteArtifacts", { count: artifactFiles, size: formatBytes(artifactBytes) })}</p> : null}
						</>
					) : project && !running && movedCount < sessions.length ? (
						<p role="alert" className="text-sm text-settings-label">{t("moveProject.failed", { done: movedCount, total: sessions.length })}</p>
					) : failedCount > 0 && !project ? (
						<p role="alert" className="text-sm text-settings-label">
							{t("cloudSuggest.batch.partial", { moved: movedCount, total: movableCount })}
						</p>
					) : null}
					{failure ?? planProblem ? <p role="alert" className="text-sm text-destructive">{failure ?? planProblem}</p> : null}
					{tooLate ? <p role="status" className="text-sm text-settings-muted">{t("move.cancelTooLate")}</p> : null}
				</div>
				<div className={cn(settingsDialogFooterClass, "py-4")}>
					{finished && ready.length === 0 && !failure ? (
						<Button type="button" variant="primary" onClick={close}>
							{t("cloudSuggest.batch.close")}
						</Button>
					) : (
						<>
							{canCancel ? (
								<Button loading={cancelling} loadingLabel={t("move.cancelling")} type="button" variant="secondary" onClick={() => void cancel()} disabled={tooLate}>
									{finished && !running ? t("cloudSuggest.batch.close") : t("confirm.cancel")}
								</Button>
							) : null}
							<Button loading={running && !cancelling} loadingLabel={t("move.moving")} type="button" variant="primary" onClick={() => void start()} disabled={cancelling || !canStart} data-testid="move-sessions-submit">
								{/* The title says how many; the button says what it does, as the single move does. */}
								{failedCount > 0 || (project && finished) ? t("move.retry") : project ? t("moveProject.confirm") : t("move.submit")}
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

/** What a whole project's move needs beside its sessions' own: which move, where to, the plan and issue intake. */
function useProjectMove({ project, cli, sessionIds }: BatchMoveRequest) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { client } = useCloudCp();
	const { org } = useCloudOrg();
	const offering = useCloudOffering();
	const billing = useCloudBilling();
	const workspaces = useWorkspaceQuery();
	const cloudSessions = useCloudSessionsQuery();
	const sourceOrgId = project?.cloudOrgId ?? cli?.cloudOrgId;
	const toCloud = !sourceOrgId;
	const workspace = project && workspaces.data?.find((candidate) => candidate.id === project.id && !candidate.hostId && (candidate.kind === CLOUD_PROJECT_KIND) !== toCloud);
	const listed = workspace?.sessions ?? (cli ? workspaces.data?.flatMap((candidate) => (candidate.hostId ? [] : candidate.sessions)).filter((session) => sessionIds.includes(session.id) && Boolean(session.cloud) !== toCloud) : undefined) ?? [];
	const live = listed
		.filter((session) => (toCloud ? canMoveToCloud(session) || canMoveOrchestratorToCloud(session) : sessionIsActive(session)))
		.sort((a, b) => Number(isOrchestratorSession(b)) - Number(isOrchestratorSession(a)));
	// Once a move runs, a session that moved away stays listed with its outcome.
	const [kept, setKept] = useState<WorkspaceSession[]>();
	const sessions = kept ? [...kept, ...live.filter((session) => !kept.some((other) => other.id === session.id))] : live;
	const latest = useRef(sessions);
	const now = useRef(listed);
	useEffect(() => {
		latest.current = sessions;
		now.current = listed;
		if (kept && sessions.length > kept.length) setKept(sessions);
	});
	// A project whose sessions all moved before only its intake is left for.
	const movedTo = workspace?.sessions.find((session) => session.movedTo)?.movedTo;
	const destination = toCloud ? cloudSessions.data?.find((session) => session.id === movedTo?.sessionId)?.projectId : undefined;
	const orgId = sourceOrgId ?? org?.id ?? "";
	const here = (id: string): ProjectRef => ({ hostId: LOCAL_HOST, projectId: id });
	const cloud = (id: string): ProjectRef => ({ ...here(id), cloud: { client, orgId } });
	const from = toCloud ? here(project?.id ?? "") : cloud(project?.id ?? "");
	const to = (id = "") => (toCloud ? cloud(id) : here(id));
	const computer = t("remote.thisComputer");
	return {
		sessions,
		destination,
		loading: (project ?? cli) !== undefined && !kept && (workspaces.data === undefined || cloudSessions.isLoading),
		intakePending: toCloud && workspace?.intakeMovePending === true,
		host: toCloud ? t("remote.aoCloud") : computer,
		source: toCloud ? computer : t("remote.aoCloud"),
		planProblem: (count: number) => ((project ?? cli) && toCloud && offering.selfServeBilling && billing.data ? moveErrorText(planRefusal(billing.data, count)) : undefined),
		freeze: () => setKept((current) => current ?? sessions),
		current: () => latest.current,
		live: (id: string) => now.current.find((session) => session.id === id),
		/** Lists the sessions again, for one started while the others moved. */
		refresh: async () => {
			await queryClient.refetchQueries({ queryKey: toCloud ? workspaceQueryKeyForHost(LOCAL_HOST) : cloudSessionsQueryKey });
			await tick();
		},
		/** Issue intake stops first, so it starts no session this move leaves behind. Cloud has nowhere to remember a pause, so there it stops at the hand-over. */
		pauseIntake: async (id?: string): Promise<Intake | null | undefined> =>
			!project ? undefined : toCloud ? pauseIntake(from, to(id)) : readIntake(from).then((intake) => (intake?.enabled ? intake : undefined), () => null),
		restoreIntake: async (id: string | undefined, intake: Intake | undefined) => {
			if (toCloud) await restoreIntake(from, to(id), intake);
		},
		handOverIntake: async (id: string, intake: Intake) => {
			if (!toCloud && !(await setIntake(from, { ...intake, enabled: false }).then(() => true, () => false))) return false;
			return handOverIntake(from, to(id), intake);
		},
	};
}

function tick(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 100));
}

function failureText(error: Error): string {
	return (error instanceof MoveError && moveErrorText(error.code)) || error.message;
}

type RowProps = { session: WorkspaceSession; cancelled?: ReturnType<typeof cancelText>; onState: (id: string, move: RowMove, state: RowState) => void };

/** One session in the batch: its branch, what it would push, and how its move went. */
function MoveToCloudRow({ session, cancelled, onState }: RowProps) {
	const { t } = useTranslation();
	const move = useSessionMove(session);
	const status = rowStatus(move, move.target !== undefined);
	const changes = move.changes.length;
	const untracked = move.changes.filter((change) => change.untracked).length;
	const withheld = move.withheld.length;
	// Only the files that stay: the rest are copied with their session.
	const artifactFiles = move.copiesArtifacts ? 0 : (move.artifacts?.files ?? 0);
	const artifactBytes = move.copiesArtifacts ? 0 : (move.artifacts?.bytes ?? 0);
	const access = status === "unavailable" ? move.access : undefined;
	const repos = move.accessRepos.join("\n");
	const completeFailed = Boolean(move.result?.completeError);
	const warned = (move.result?.warnings?.length ?? 0) > 0;
	useEffect(() => {
		onState(session.id, {
			moving: move.moving, repo: move.repo, projectId: move.project?.id, cancel: move.cancel, createdProjectId: move.createdProjectId,
			start: async (options) => {
				const result = await move.start(options);
				return result && { projectId: result.projectId, sessionId: result.sessionId, notes: [...(result.completeError ? [t("move.completeFailed")] : []), ...(result.warnings ?? []).map((warning) => moveWarningText(warning, t))] };
			},
			problem: move.error ? failureText(move.error) : move.unavailable,
		}, { status, changes, untracked, withheld, artifactFiles, artifactBytes, access, repos, completeFailed, warned, canCancel: move.canCancel, cancelTooLate: move.cancelTooLate });
	});
	const step = !move.step || move.step === "clone"
		? t("move.moving")
		: move.step === "project"
			? t("move.step.project", { repo: move.repoName })
			: t(`move.step.${move.step}`, { branch: move.branch });
	return (
		<MoveRow
			session={session} status={status} step={step} progress={move.progress} branch={move.branch} changes={changes} error={move.error} cancelled={cancelled}
			// Signing in or connecting GitHub is asked for once, above the rows.
			unavailable={access ? t("move.waitingForAccess") : move.unavailable}
			finishFailed={completeFailed ? t("move.completeFailed") : undefined}
			done={t("move.done")}
		>
			{status === "moved" ? <MoveWarnings sessionId={session.id} warnings={move.result?.warnings} /> : null}
		</MoveRow>
	);
}

/** A Cloud session in the batch, moving to this computer. */
function MoveHereRow({ session, orgId, intoProjectId, cancelled, onState }: RowProps & { orgId: string; intoProjectId?: string }) {
	const { t } = useTranslation();
	const move = useMoveHere(session, orgId, intoProjectId);
	const status = rowStatus(move, move.ready);
	const changes = move.changes.length;
	const completeFailed = Boolean(move.result?.deleteError);
	const notes = move.result ? movedHereNotes(move.result, t) : [];
	useEffect(() => {
		onState(session.id, {
			moving: move.moving, repo: move.repoName, projectId: move.target?.projectId, cancel: move.cancel, createdProjectId: () => undefined,
			start: async (options) => {
				const result = await move.start(options);
				return result && { projectId: result.projectId, sessionId: result.sessionId, notes: [...(result.deleteError ? [t("moveHere.deleteFailed", { title: session.title })] : []), ...movedHereNotes(result, t)] };
			},
			problem: move.error ? failureText(move.error) : move.unavailable,
			looseFiles: move.looseFiles?.paths,
		}, { status, changes, untracked: 0, withheld: 0, artifactFiles: 0, artifactBytes: 0, completeFailed, warned: notes.length > 0, canCancel: move.canCancel || !move.moving, cancelTooLate: move.tooLate });
	});
	const step = !move.step
		? t("move.moving")
		: move.step === "clone"
			? t("moveHere.step.clone", { repo: move.repoName, path: move.cloneParent })
			: move.step === "export" || move.step === "artifacts" || move.step === "project"
				? t(`move.step.${move.step}`, { branch: move.branch, repo: move.repoName })
				: t(`moveHere.step.${move.step}`);
	return (
		<MoveRow
			session={session} status={status} step={step} progress={move.progress} branch={move.branch} changes={changes} error={move.error} cancelled={cancelled}
			unavailable={move.unavailable}
			finishFailed={completeFailed ? t("moveHere.deleteFailed", { title: session.title }) : undefined}
			done={t("moveHere.done")}
		>
			{status === "ready" ? <LooseFileList files={move.looseFiles} /> : null}
			{notes.length > 0 ? <span role="alert" className="block text-xs text-warning">{notes.join(" ")}</span> : null}
		</MoveRow>
	);
}

function MoveRow({ session, status, step, progress, branch, changes, error, cancelled, unavailable, finishFailed, done, children }: {
	session: WorkspaceSession;
	status: RowStatus;
	step: string;
	progress?: MoveProgressText;
	branch: string;
	changes: number;
	error?: Error;
	cancelled?: ReturnType<typeof cancelText>;
	unavailable?: string;
	finishFailed?: string;
	done: string;
	children?: ReactNode;
}) {
	const { t } = useTranslation();
	// Said in place of what the session would push, until it moves again.
	const note = status === "checking" || status === "ready" ? cancelled : undefined;
	const working = midTurn(session);
	const detail = note
		? [note.title, note.body].filter(Boolean).join(" · ")
		: status === "checking"
			? t("move.loading")
			: status === "unavailable"
				? unavailable ?? ""
				: status === "moving"
					? [step, progress?.text].filter(Boolean).join(" · ")
					: status === "moved"
						? finishFailed ?? done
						: status === "failed" && error
							? failureText(error)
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
				<span role="status" className="sr-only">{status === "moving" ? [step, progress?.announced].filter(Boolean).join(" · ") : null}</span>
				<span
					className={cn("block text-xs", status === "failed" ? "text-destructive" : finishFailed ? "text-warning" : "text-settings-muted")}
					role={status === "failed" || finishFailed || note ? "alert" : undefined}
					aria-hidden={status === "moving"}
				>
					{detail}
				</span>
				{children}
			</span>
			{branch ? <span className="min-w-0 max-w-[40%] shrink truncate font-mono text-xs text-settings-muted">{branch}</span> : null}
		</li>
	);
}

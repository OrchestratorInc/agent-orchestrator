import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "@/components/app-icons";
import { useCloudBilling } from "../hooks/useCloudBilling";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useMoveOrchestratorHere } from "../hooks/useMoveOrchestratorHere";
import { planRefused, type SessionMove, useSessionMove } from "../hooks/useSessionMove";
import { useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { moveErrorText } from "../lib/cloud-move-state";
import { canMoveToCloud } from "../lib/cloud-suggestions/hooks";
import { MoveError, type MoveStep } from "../lib/move-session";
import { workerRoomBesideOrchestrator } from "../lib/runs-on";
import { useOpenOrchestrator } from "../lib/navigate-to-session";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_PROJECT_KIND, type WorkspaceSession } from "../types/workspace";
import { BatchMoveRow, type RowState } from "./cloud-suggestions/MoveSessionsDialog";
import { MoveCloudAccess, useMoveSignIn } from "./MoveCloudAccess";
import { LooseFileList } from "./LooseFileList";
import { keptInCloudNotes, moveFailureNote, MoveStepList } from "./MoveSteps";
import { MoveWarnings } from "./MoveWarnings";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogTitle, settingsDialogBodyClass, settingsDialogContentClass, settingsDialogFooterClass, settingsDialogHeaderClass } from "./ui/dialog";

const NO_SESSIONS: WorkspaceSession[] = [];

/** The frame both directions share: what moves, its progress, and how it went. */
function MoveFrame({ title, body, busy, onClose, children, footer }: { title: string; body: ReactNode; busy: boolean; onClose: () => void; children: ReactNode; footer: ReactNode }) {
	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent
				className={cn(settingsDialogContentClass, "w-[min(460px,calc(100vw-24px))]")}
				data-testid="move-orchestrator-dialog"
				data-dialog-layout="confirm"
				// The footer always holds the way out, so no corner ✕ (DESIGN.md, modal composition).
				showCloseButton={false}
				onEscapeKeyDown={(event) => busy && event.preventDefault()}
				onInteractOutside={(event) => busy && event.preventDefault()}
			>
				<div className={cn(settingsDialogHeaderClass, "border-b-0 p-5")}>
					<DialogTitle className="settings-dialog-title text-base">{title}</DialogTitle>
					<DialogDescription asChild>
						<div className="text-control leading-5 text-settings-muted">{body}</div>
					</DialogDescription>
				</div>
				<div className={cn(settingsDialogBodyClass, "gap-3 px-5 pt-0 text-sm")}>{children}</div>
				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "gap-2 border-t-0 p-4 pt-1 px-5! pb-5!")}>{footer}</div>
			</DialogContent>
		</Dialog>
	);
}

function MoveProblem({ error, notes }: { error?: Error; notes: Parameters<typeof moveFailureNote>[1] }) {
	if (!error) return null;
	return (
		<div role="alert" className="space-y-1 text-destructive">
			<p>{(error instanceof MoveError && moveErrorText(error.code)) || error.message}</p>
			{moveFailureNote(error, notes)}
		</div>
	);
}

function Checking({ starting = false }: { starting?: boolean }) {
	const { t } = useTranslation();
	return (
		<p role="status" className="flex items-center gap-2 text-settings-muted">
			<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
			{t(starting ? "moveHere.starting" : "move.loading")}
		</p>
	);
}

/**
 * Moves an orchestrator to Cloud with its chat, rules, routines and reminders,
 * then its workers of this computer the person left ticked, one after another.
 * The ones the plan has no room for stay here and still report to it.
 */
export function MoveOrchestratorToCloud({ session, onClose }: { session: WorkspaceSession; onClose: () => void }) {
	const { t } = useTranslation();
	const openOrchestrator = useOpenOrchestrator();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const openSettings = useUiStore((state) => state.openGlobalSettings);
	const move = useSessionMove(session);
	const offering = useCloudOffering();
	const signIn = useMoveSignIn();
	const workspace = useWorkspaceQuery().data?.find((candidate) => candidate.id === session.workspaceId && candidate.kind !== CLOUD_PROJECT_KIND && !candidate.hostId);
	const name = workspace?.identity?.name || workspace?.name || session.workspaceName;
	// Its workers as they were when the dialog opened; one that moved stays listed with how it went.
	const [workers] = useState(() => (workspace?.sessions ?? NO_SESSIONS).filter(canMoveToCloud));
	const forWorkers = workerRoomBesideOrchestrator(useCloudBilling().data) ?? Number.POSITIVE_INFINITY;
	const [unticked, setUnticked] = useState<ReadonlySet<string>>(() => new Set());
	const coming = useMemo(() => new Set(workers.filter((worker) => !unticked.has(worker.id)).slice(0, forWorkers).map((worker) => worker.id)), [forWorkers, unticked, workers]);
	const moves = useRef(new Map<string, SessionMove>());
	const [rows, setRows] = useState<Record<string, RowState>>({});
	const register = useCallback((id: string, workerMove: SessionMove, state: RowState) => {
		moves.current.set(id, workerMove);
		setRows((current) => (JSON.stringify(current[id]) === JSON.stringify(state) ? current : { ...current, [id]: state }));
	}, []);
	const [movingWorkers, setMovingWorkers] = useState(false);
	const busy = move.moving || movingWorkers;
	const failed = workers.filter((worker) => rows[worker.id]?.status === "failed");

	const finish = (projectId: string) => {
		onClose();
		openOrchestrator(projectId);
		showGlobalToast(t("orchestratorMove.doneCloud", { name }), undefined, { tone: "success" });
	};
	const start = async () => {
		// One move for the person, from the orchestrator to its last worker.
		setMovingWorkers(true);
		const moved = move.result ?? await move.start();
		if (!moved) return setMovingWorkers(false);
		let all = !moved.completeError && !moved.warnings?.length;
		for (const worker of workers) {
			const state = moves.current.get(worker.id);
			if (!coming.has(worker.id) || !state || state.result) continue;
			const workerMoved = await state.start({ projectId: moved.projectId });
			if (!workerMoved || workerMoved.completeError || workerMoved.warnings?.length) all = false;
		}
		setMovingWorkers(false);
		if (all) finish(moved.projectId);
	};

	const { step, error, result, access, unavailable, loading } = move;
	const signedOut = access === "sign_in";
	const ready = step !== undefined || (!loading && !access && !unavailable);
	const choosePlan = () => {
		onClose();
		openSettings("billing");
	};
	return (
		<MoveFrame
			title={t("orchestratorMove.titleCloud", { name })}
			body={t("orchestratorMove.bodyCloud")}
			busy={busy}
			onClose={onClose}
			footer={result && !movingWorkers && failed.length === 0 ? (
				<Button type="button" variant="primary" onClick={() => finish(result.projectId)}>{t("orchestratorMove.open")}</Button>
			) : (
				<>
					<Button type="button" variant="secondary" onClick={onClose} disabled={busy}>{result ? t("cloudSuggest.batch.close") : t("confirm.cancel")}</Button>
					{signedOut && !loading ? (
						<Button loading={signIn.waiting} loadingLabel={t("cloudSuggest.signingInShort")} type="button" variant="primary" onClick={signIn.start} disabled={signIn.disabled}>{t("move.signInShort")}</Button>
					) : move.needsPlan && step === undefined ? (
						<Button type="button" variant="primary" onClick={choosePlan}>{t("move.choosePlan")}</Button>
					) : (
						<>
							{planRefused(error) && offering.selfServeBilling && !busy ? <Button type="button" variant="secondary" onClick={choosePlan}>{t("move.choosePlan")}</Button> : null}
							<Button autoFocus loading={busy} loadingLabel={t("move.moving")} type="button" variant="primary" onClick={() => void start()} disabled={!result && (!ready || !move.target)}>
								{error || result ? t("move.retry") : t("orchestratorMove.submitCloud")}
							</Button>
						</>
					)}
				</>
			)}
		>
			{step !== undefined ? (
				<MoveStepList
					steps={move.steps}
					step={step}
					error={error}
					finished={Boolean(result)}
					lastFailed={Boolean(result?.completeError)}
					artifactsProgress={move.artifactsProgress}
					label={(candidate) => t(`orchestratorMove.toCloud.${candidate as Exclude<MoveStep, "clone">}`)}
				/>
			) : loading ? <Checking /> : access && !signedOut ? <MoveCloudAccess access={access} repos={move.accessRepos} /> : unavailable && !signedOut ? <p className="text-settings-muted">{unavailable}</p> : null}
			{workers.length > 0 ? (
				<section className="flex flex-col gap-1" aria-label={t("orchestratorMove.workers")}>
					<p className="text-xs font-medium text-settings-muted">{t("orchestratorMove.workers")}</p>
					<ul className="settings-thin-scrollbar flex max-h-56 flex-col divide-y divide-border overflow-y-auto">
						{workers.map((worker) => {
							const ticked = coming.has(worker.id);
							const noRoom = !ticked && coming.size >= forWorkers;
							const choosing = step === undefined && !busy;
							return (
								<BatchMoveRow
									key={worker.id}
									session={worker}
									onState={register}
									choice={choosing || !ticked ? (
										<Checkbox
											checked={ticked}
											disabled={!choosing || noRoom}
											aria-label={t("orchestratorMove.bring", { title: worker.title })}
											// The room one leaves is offered to the others, and none of them ticks itself.
											onCheckedChange={(next) => setUnticked(new Set(workers.filter((other) => other === worker ? next !== true : !coming.has(other.id)).map((other) => other.id)))}
										/>
									) : undefined}
									note={ticked ? undefined : t(noRoom ? "orchestratorMove.noRoom" : "orchestratorMove.stays")}
								/>
							);
						})}
					</ul>
				</section>
			) : null}
			<MoveProblem error={error} notes={{ unknown: t("move.failedUnknown"), notRolledBack: t("move.failedNotRolledBack"), resumed: t("orchestratorMove.unchangedHere"), rolledBack: t("orchestratorMove.unchangedHere") }} />
			{result && failed.length > 0 && !busy ? <p role="alert" className="text-settings-label">{t("orchestratorMove.workersStayed")}</p> : null}
			{result?.completeError ? <p role="alert" className="text-settings-label">{t("move.completeFailed")}</p> : null}
			<MoveWarnings sessionId={session.id} warnings={result?.warnings} />
		</MoveFrame>
	);
}

/**
 * Brings an orchestrator from Cloud to this computer. Its workers in Cloud
 * keep running there and report to it here.
 */
export function MoveOrchestratorHere({ session, orgId, onClose }: { session: WorkspaceSession; orgId: string; onClose: () => void }) {
	const { t } = useTranslation();
	const openOrchestrator = useOpenOrchestrator();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const move = useMoveOrchestratorHere(session, orgId);
	const { step, error, result, moving, loading, unavailable, name, workers } = move;
	const open = (projectId: string, notes: string[] = []) => {
		onClose();
		openOrchestrator(projectId);
		showGlobalToast(t("orchestratorMove.doneHere", { name }), notes.join(" ") || undefined, { tone: "success", ...(notes.length ? { durationMs: 0, dismissible: true } : {}) });
	};
	const start = async () => {
		const moved = await move.start();
		if (moved && !moved.deleteError) open(moved.projectId, [...keptInCloudNotes(t, moved), ...moved.warnings]);
	};
	return (
		<MoveFrame
			title={t("orchestratorMove.titleHere", { name })}
			body={t("orchestratorMove.bodyHere")}
			busy={moving}
			onClose={onClose}
			footer={result ? (
				<Button type="button" variant="primary" onClick={() => open(result.projectId)}>{t("orchestratorMove.open")}</Button>
			) : (
				<>
					<Button type="button" variant="secondary" onClick={onClose} disabled={moving}>{t("confirm.cancel")}</Button>
					<Button autoFocus loading={moving} loadingLabel={t("move.moving")} type="button" variant="primary" onClick={() => void start()} disabled={!move.ready}>
						{error ? t("move.retry") : t("orchestratorMove.submitHere")}
					</Button>
				</>
			)}
		>
			{step !== undefined ? (
				<MoveStepList
					steps={move.steps}
					step={step}
					error={error}
					finished={Boolean(result)}
					lastFailed={Boolean(result?.deleteError)}
					artifactsProgress={move.artifactsProgress}
					label={(candidate) => t(`orchestratorMove.toHere.${candidate as Exclude<MoveStep, "project">}`)}
				/>
			) : loading ? <Checking starting={move.starting} /> : unavailable ? <p className="text-settings-muted">{unavailable}</p> : <LooseFileList files={move.looseFiles} />}
			{workers > 0 && !result ? <p className="text-settings-muted">{t("orchestratorMove.cloudWorkersStay", { count: workers })}</p> : null}
			<MoveProblem error={error} notes={{ unknown: t("move.failedUnknown"), notRolledBack: t("moveHere.failedNotRestarted"), resumed: t("orchestratorMove.unchangedCloud"), rolledBack: t("orchestratorMove.unchangedCloud") }} />
			{result?.deleteError ? <p role="alert" className="text-settings-label">{t("orchestratorMove.cloudCopyLeft")}</p> : null}
		</MoveFrame>
	);
}

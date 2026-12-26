import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRightLeft, LoaderCircle, TriangleAlert } from "@/components/app-icons";
import { useHarnessUpdateNoticeClearance } from "../hooks/useHarnessUpdateNoticeClearance";
import { hostMoveRunning, useHostMove, useMachineId } from "../hooks/useHostMove";
import { useMoveProject, useMoveSession, useMoveTargets } from "../hooks/useMoveSession";
import { useTransferState } from "../hooks/useSessionMovedTo";
import { clientForSessionHost } from "../lib/host-clients";
import type { DaemonMove } from "../lib/host-move";
import { LOCAL_HOST } from "../lib/hosts";
import { cancelWaitingMove, clearMove, midTurn, moveEnded, moveKey, showMove, useMoveStore, type MoveState, type MoveTarget } from "../lib/move-runner";
import { useUiStore } from "../stores/ui-store";
import { isOrchestratorSession, sessionIsActive, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";

/** Refusals that the same move cannot get past by retrying. */
const FINAL_REFUSALS = new Set(["TRANSFER_DEFAULT_BRANCH", "TRANSFER_UNSUPPORTED", "SESSION_MOVED"]);

/** What the move is doing now, such as "Copying the work". */
export function useMoveStepText(move: MoveState | undefined): string {
	const { t } = useTranslation();
	if (!move || move.phase !== "moving") return move?.phase === "waiting" ? t("moveSession.waitingTitle") : "";
	return t(`moveSession.step.${move.step ?? "prepare"}`, { host: move.targetLabel });
}

/** A session's move, on the session: the mid-turn choice, progress, and a failure with its way out. */
export function MoveBanner({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const developerMode = useUiStore((state) => state.developerMode);
	const key = moveKey(session.hostId, session.id);
	const move = useMoveStore((state) => state.moves[key]);
	const actions = useMoveSession(session);
	const [busy, setBusy] = useState(false);
	const stepText = useMoveStepText(move);
	useEffect(() => showMove(key), [key]);
	useFollowHostMove(session, move, actions?.follow);
	const active = sessionIsActive(session);
	const moved = Boolean(useTransferState(active ? undefined : session).data?.movedTo);
	const outdated = moved && move?.phase !== "waiting" && move?.phase !== "moving";
	useEffect(() => {
		if (outdated) clearMove(key);
	}, [outdated, key]);
	if (!actions || outdated) return null;
	if (!move || (move.phase === "done" && !move.result?.commitError)) {
		return developerMode ? <MoveRequestRow session={session} start={actions.start} /> : null;
	}

	const host = move.targetLabel;
	const awaitsAnswer = midTurn(session) && session.activity?.state === "waiting_input";
	const run = (work: () => Promise<void>) => {
		setBusy(true);
		void work().finally(() => setBusy(false));
	};
	const dismiss = <CloseButton aria-label={t("common.close")} onClick={actions.dismiss} size="icon-xs" />;
	// A new turn started before the move could: ask again rather than fail.
	if (move.phase === "asking" || (move.phase === "failed" && move.error?.code === "TRANSFER_AGENT_BUSY")) {
		return (
			<Row icon={<ArrowRightLeft aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />} title={awaitsAnswer ? t("moveSession.waitingAnswer") : t("moveSession.busyTitle")} detail={t("moveSession.busyBody")}>
				<Button size="sm" variant="secondary" onClick={() => actions.retry({ stopTurn: true })}>{t("moveSession.stopAndMove")}</Button>
				<Button size="sm" variant="primary" onClick={() => actions.retry({ afterTurn: true })}>{t("moveSession.afterTurn")}</Button>
				{dismiss}
			</Row>
		);
	}
	if (move.phase === "waiting" || move.phase === "moving") {
		return (
			<Row icon={<LoaderCircle aria-hidden="true" className="size-icon-sm shrink-0 animate-spin text-[var(--color-status-working)]" />} title={t("moveSession.moving", { host })} detail={move.phase === "waiting" && awaitsAnswer ? t("moveSession.waitingAnswer") : stepText}>
				{move.phase === "waiting" ? <Button size="sm" variant="ghost" onClick={() => cancelWaitingMove(key)}>{t("moveSession.cancelMove")}</Button> : null}
			</Row>
		);
	}
	const alert = <TriangleAlert aria-hidden="true" className="size-icon-sm shrink-0 text-destructive" />;
	if (move.phase === "done") {
		return (
			<Row alert icon={alert} title={t("moveSession.commitFailed", { target: host, message: move.result?.commitError ?? "" })}>
				<Button size="sm" variant="secondary" disabled={busy} onClick={() => run(actions.retryCommit)}>{t("moveSession.retry")}</Button>
				{dismiss}
			</Row>
		);
	}
	const error = move.error;
	if (error?.code === "RECEIVE_UNCONFIRMED") {
		return (
			<Row alert icon={alert} title={t("moveSession.unconfirmed", { host })}>
				<Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => actions.keepHere(error.transferId))}>{t("moveSession.keepHere")}</Button>
				<Button size="sm" variant="secondary" disabled={busy} onClick={() => actions.retry()}>{t("moveSession.retry")}</Button>
			</Row>
		);
	}
	return (
		<Row alert icon={alert} title={t("moveSession.failed", { host, message: error?.message ?? "" })} detail={error?.resumedSource ? t("moveSession.resumed") : t("moveSession.notResumed")}>
			{error?.code && FINAL_REFUSALS.has(error.code) ? null : <Button size="sm" variant="secondary" onClick={() => actions.retry()}>{t("moveSession.retry")}</Button>}
			{dismiss}
		</Row>
	);
}

/** Shows a move this app did not start: an agent, the CLI or another window asked the session's computer for it. */
function useFollowHostMove(session: WorkspaceSession, shown: MoveState | undefined, follow: ((move: DaemonMove, hostId: string) => void) | undefined) {
	const following = shown?.phase === "waiting" || shown?.phase === "moving";
	// A move marks its session ended before it finishes, so an ended one is read once too.
	const move = useHostMove(session, { poll: !following && sessionIsActive(session) }).data;
	const running = !following && hostMoveRunning(move) && !moveEnded(move.transferId) ? move : undefined;
	const machineId = useMachineId(Boolean(running && session.hostId));
	const start = useRef(follow);
	start.current = follow;
	useEffect(() => {
		if (!running || (session.hostId && !machineId)) return;
		const to = running.destination.hostId;
		start.current?.(running, to === machineId ? LOCAL_HOST : to);
	}, [running, machineId, session.hostId]);
}

/** The agent's ask to move its session, read while its turn runs and once more as the turn ends. */
function MoveRequestRow({ session, start }: { session: WorkspaceSession; start: (target: MoveTarget, options: { afterTurn: boolean }) => void }) {
	const working = session.activity?.state === "active" || session.activity?.state === "blocked";
	const request = useQuery({
		queryKey: [...moveRequestKey(session), working],
		queryFn: async () => {
			const res = await clientForSessionHost(session.hostId).GET("/api/v1/sessions/{sessionId}/move-request", { params: { path: { sessionId: session.id } } });
			return res.data?.request ?? null;
		},
		enabled: !session.cloud && sessionIsActive(session),
		refetchInterval: working ? 3000 : false,
	}).data;
	return request ? <MoveRequestCard session={session} request={request} start={start} /> : null;
}

const moveRequestKey = (session: WorkspaceSession) => ["move-request", session.hostId ?? LOCAL_HOST, session.id];

/** Pick the computer, then Move or Not now. */
function MoveRequestCard({ session, request, start }: { session: WorkspaceSession; request: { host?: string; reason?: string }; start: (target: MoveTarget, options: { afterTurn: boolean }) => void }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const moveProject = useMoveProject();
	const [picked, setPicked] = useState<string>();
	const orchestrator = isOrchestratorSession(session);
	const { targets, reason } = useMoveTargets(session, { wholeProject: orchestrator });
	const id = (target: MoveTarget) => `${target.hostId}:${target.projectId}`;
	const twice = (target: MoveTarget) => targets.filter((other) => other.hostId === target.hostId).length > 1;
	const choice = targets.find((target) => id(target) === picked)
		?? targets.find((target) => target.label.toLowerCase() === request.host?.toLowerCase())
		?? targets[0];
	const answer = (move: boolean) => {
		void clientForSessionHost(session.hostId).DELETE("/api/v1/sessions/{sessionId}/move-request", { params: { path: { sessionId: session.id } } }).catch(() => undefined);
		queryClient.setQueriesData({ queryKey: moveRequestKey(session) }, null);
		if (!move || !choice) return;
		// An orchestrator moves only with its whole project.
		if (orchestrator) void moveProject({ id: session.workspaceId, name: session.workspaceName, hostId: session.hostId } as WorkspaceSummary, choice);
		else start(choice, { afterTurn: true });
	};
	return (
		<Row
			icon={<ArrowRightLeft aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />}
			title={orchestrator ? t("moveRequest.titleProject", { project: session.workspaceName }) : t("moveRequest.title")}
			wrap={targets.length === 0}
			detail={targets.length === 0 ? reason ?? t("moveRequest.noTarget") : request.reason || undefined}
		>
			{targets.length > 1 && choice ? (
				<SettingsOptionMenu<string>
					aria-label={t("moveRequest.pick")}
					value={id(choice)}
					onChange={setPicked}
					triggerVariant="ghost"
					menuAlign="end"
					options={targets.map((target) => ({ value: id(target), label: twice(target) ? `${target.label} · ${target.projectName}` : target.label }))}
				/>
			) : null}
			<Button size="sm" variant="ghost" onClick={() => answer(false)}>{t("moveRequest.notNow")}</Button>
			{choice ? <Button size="sm" variant="primary" onClick={() => answer(true)}>{t("moveRequest.moveTo", { host: choice.label })}</Button> : null}
		</Row>
	);
}

export function Row({ icon, title, detail, alert = false, wrap = alert, children }: { icon: ReactNode; title: string; detail?: string; alert?: boolean; wrap?: boolean; children?: ReactNode }) {
	const [row, setRow] = useState<HTMLElement | null>(null);
	const clearance = useHarnessUpdateNoticeClearance(row);
	return (
		<div ref={setRow} role={alert ? "alert" : "status"} aria-atomic="true" style={clearance ? { paddingRight: clearance + 16 } : undefined} className="flex shrink-0 items-center gap-2.5 border-b border-border bg-surface px-4 py-2" data-session-banner="" data-testid="move-banner">
			{icon}
			<p className={wrap ? "min-w-0 flex-1 text-xs leading-snug" : "min-w-0 flex-1 truncate text-xs"}>
				<span className={alert ? "font-medium text-destructive" : "font-medium"}>{title}</span>
				{detail ? <span className="text-muted-foreground"> · {detail}</span> : null}
			</p>
			{children}
		</div>
	);
}

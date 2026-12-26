import { useQueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { components } from "../../api/schema";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { clientForSessionHost, labelForHost } from "../lib/host-clients";
import { LOCAL_HOST, type HostId } from "../lib/hosts";
import { askMove, clearMove, midTurn, moveKey, moveShown, runMove, useMoveStore, type MoveTarget } from "../lib/move-runner";
import { cancelMove, commitMove, resumeSource, type DaemonMove, type MoveInput, type MoveResult } from "../lib/host-move";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { projectsWithRepo, workspacesRepeatingRepo, workspacesWithRepo } from "../lib/repo-hosts";
import { useUiStore } from "../stores/ui-store";
import { isOrchestratorSession, sessionIsActive, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { hostMoveKey } from "./useHostMove";
import { toWorkspaceSession, useRemoteWorkspaces, useWorkspaceQuery, workspaceQueryKeyForHost } from "./useWorkspaceQuery";

type Project = components["schemas"]["Project"];

/**
 * Where a session can move: on each other computer, its projects of just this
 * repository, or else the workspaces that hold it. A whole project moves only
 * to the former. reason says why there is no target although another computer
 * may have the repository; hasOtherComputer is whether one is connected at all.
 */
export function useMoveTargets(session: { hostId?: string; workspaceId: string } | undefined, { cachedOnly = false, wholeProject = false } = {}) {
	const { t } = useTranslation();
	const options = { enabled: Boolean(session) && !cachedOnly, subscribed: Boolean(session) };
	const localQuery = useWorkspaceQuery({ ...options, includeCloud: false });
	const remoteQuery = useRemoteWorkspaces(options);
	const local = localQuery.data ?? [];
	const remote = (remoteQuery.data ?? []).filter((workspace) => workspace.hostId && !remoteQuery.failedHostIds.includes(workspace.hostId));
	if (!session) return { targets: [], hasOtherComputer: false };
	const sourceHost = session.hostId ?? LOCAL_HOST;
	const workspaces = sourceHost === LOCAL_HOST ? local : remote.filter((workspace) => workspace.hostId === sourceHost);
	const source = workspaces.find((workspace) => workspace.id === session.workspaceId);
	const runsOrchestrator = (hostId: string, projectId: string) =>
		(hostId === LOCAL_HOST ? local : remote.filter((workspace) => workspace.hostId === hostId))
			.find((workspace) => workspace.id === projectId)?.sessions.some((other) => isOrchestratorSession(other) && sessionIsActive(other)) ?? false;
	const label = (hostId: HostId) => hostId === LOCAL_HOST ? t("remote.thisComputer") : labelForHost(hostId) ?? hostId;
	const elsewhere = (project: { hostId: HostId }) => project.hostId !== sourceHost;
	const projects = projectsWithRepo(local, remote, source).filter(elsewhere);
	const inWorkspaces = workspacesWithRepo(local, remote, source).filter((workspace) => elsewhere(workspace) && !projects.some((project) => project.hostId === workspace.hostId));
	const targets: (MoveTarget & { projectName: string; orchestrator: boolean })[] = [...projects, ...(wholeProject ? [] : inWorkspaces)]
		.map((project) => ({
			...project,
			label: label(project.hostId),
			orchestrator: runsOrchestrator(project.hostId, project.projectId),
		}));
	const others = [...local.map((workspace) => ({ ...workspace, hostId: LOCAL_HOST })), ...remote].filter((workspace) => (workspace.hostId ?? LOCAL_HOST) !== sourceHost);
	const older = others.find((workspace) => workspace.kind === "workspace" && !workspace.workspaceRepoKeys)?.hostId;
	const reason = () => {
		if (targets.length) return undefined;
		if (source?.kind === "workspace") return t("moveSession.fromWorkspace");
		const repeating = wholeProject ? undefined : workspacesRepeatingRepo(local, remote, source).find(elsewhere)?.hostId;
		if (repeating) return t("moveSession.repeatedInWorkspace", { host: label(repeating) });
		const host = (wholeProject ? inWorkspaces[0]?.hostId : undefined) ?? older;
		if (!host) return undefined;
		return t(wholeProject ? "moveProject.onlyWorkspace" : "moveSession.olderHost", { host: label(host) });
	};
	return { targets, reason: reason(), hasOtherComputer: others.length > 0 };
}

/** Starts, finishes and settles a session's move: the menu, the banner and the unfinished-move strip share it. */
export function useMoveSession(session: WorkspaceSession | undefined) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	if (!session) return undefined;
	const key = moveKey(session.hostId, session.id);
	const sourceHost: HostId = session.hostId ?? LOCAL_HOST;
	// Clients are made only when a move runs: an offline host's client throws.
	const sourceLabel = () => sourceHost === LOCAL_HOST ? t("remote.thisComputer") : labelForHost(sourceHost) ?? sourceHost;
	const source = () => ({ client: clientForSessionHost(session.hostId), hostId: sourceHost, sessionId: session.id, label: sourceLabel(), agent: session.provider });
	const destination = (target: MoveTarget) => ({
		client: clientForSessionHost(target.hostId === LOCAL_HOST ? undefined : target.hostId),
		hostId: target.hostId,
		label: target.label,
		projectId: target.projectId,
	});
	const refresh = (hostId: HostId) => {
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(session.hostId) });
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId === LOCAL_HOST ? undefined : hostId) });
		void queryClient.invalidateQueries({ queryKey: ["session-moved-to"] });
	};
	const open = (target: MoveTarget, sessionId: string) => void navigate(sessionNavigateTarget(target.projectId, sessionId, target.hostId));

	/** An offline host has no client, so the click says so instead of doing nothing. */
	const connected = <T>(label: string, make: () => T): T | undefined => {
		try {
			return make();
		} catch {
			showGlobalToast(t("moveSession.toastFailed", { title: session.title }), `${label} is not reachable`, "error");
			return undefined;
		}
	};

	const finish = (target: MoveTarget, result: MoveResult) => {
		clearMove(key);
		const title = t("moveSession.toastDone", { host: target.label });
		const summary = [...(result.resumed ? [] : [t("moveSession.summaryBody")]), ...result.warnings].join(" ") || undefined;
		// What the move left behind stays on screen until it is read.
		const stay = result.warnings.length > 0 ? { durationMs: 0, dismissible: true } : {};
		const reachable = target.hostId === LOCAL_HOST || Boolean(labelForHost(target.hostId));
		// Watching the session: follow it there. Elsewhere: a toast that can open it.
		if (moveShown(key) || !reachable) {
			if (reachable) open(target, result.sessionId);
			showGlobalToast(title, summary, { tone: "success", ...stay });
		} else {
			showGlobalToast(title, summary ?? session.title, { tone: "success", action: { label: t("moveSession.open"), run: () => open(target, result.sessionId) }, ...stay });
		}
	};

	const run = (target: MoveTarget, input: MoveInput, options: { afterTurn?: boolean; stopTurn?: boolean } = {}) => {
		void runMove(key, input, {
			...options,
			title: session.title,
			onDone: (result: MoveResult) => {
				refresh(target.hostId);
				// Not marked moved here yet: the banner offers Retry; away from it, say so.
				if (!result.committed) {
					if (!moveShown(key)) showGlobalToast(t("moveSession.toastFailed", { title: session.title }), result.commitError, "error");
					return;
				}
				finish(target, result);
			},
			onFail: (error) => {
				refresh(target.hostId);
				if (error.code === "SESSION_MOVING") {
					void queryClient.invalidateQueries({ queryKey: hostMoveKey(session) });
					showGlobalToast(error.message);
				} else if (!moveShown(key)) {
					showGlobalToast(t("moveSession.toastFailed", { title: session.title }), error.message, "error");
				}
			},
		});
	};
	const start = (target: MoveTarget, options: { afterTurn?: boolean; stopTurn?: boolean } = {}) => {
		const from = connected(sourceLabel(), source);
		const to = from && connected(target.label, () => destination(target));
		if (from && to) run(target, { source: from, target: to }, options);
	};
	const target = (): MoveTarget | undefined => {
		const move = useMoveStore.getState().moves[key];
		return move && { hostId: move.targetHostId, projectId: move.targetProjectId, label: move.targetLabel };
	};

	return {
		key,
		start,
		/** Shows a move the session's own computer already runs. hostId is where it goes, as this app names it. */
		follow: (move: DaemonMove, hostId: HostId) => {
			const from = connected(sourceLabel(), source);
			if (!from) return;
			const target = { hostId, projectId: move.destination.projectId, label: labelForHost(hostId) ?? move.destination.label };
			run(target, { source: from, target: { ...target, client: from.client }, follow: move });
		},
		/** Moves now, or asks first when Claude is in the middle of a turn. */
		choose: (picked: MoveTarget) => {
			if (midTurn(session)) {
				askMove(key, picked, session.title);
				if (!moveShown(key)) void navigate(sessionNavigateTarget(session.workspaceId, session.id, sourceHost));
			} else {
				start(picked);
			}
		},
		retry: (options: { afterTurn?: boolean; stopTurn?: boolean } = {}) => {
			const picked = target();
			if (picked) start(picked, options);
		},
		/** Marks the source moved after only that last step failed. */
		retryCommit: async () => {
			const move = useMoveStore.getState().moves[key];
			const picked = target();
			const result = move?.result;
			if (!picked || !result) return;
			const from = connected(sourceLabel(), source);
			if (!from) return;
			const commitError = await commitMove(from, result.destination, result.transferId, result.sessionId, result.resumed);
			if (commitError) {
				useMoveStore.setState((state) => ({ moves: { ...state.moves, [key]: { ...state.moves[key], result: { ...result, commitError } } } }));
				return;
			}
			refresh(picked.hostId);
			finish(picked, result);
		},
		keepHere: async (transferId: string | undefined, picked = target()) => {
			if (!transferId || !picked) {
				showGlobalToast(t("moveSession.notResumed"), undefined, "error");
				return;
			}
			const from = connected(sourceLabel(), source);
			const to = from && connected(picked.label, () => destination(picked));
			if (!from || !to) return;
			const outcome = await cancelMove(from, transferId, to);
			if (outcome === "pending") {
				showGlobalToast(t("moveSession.unconfirmed", { host: picked.label }), undefined, "error");
				return;
			}
			clearMove(key);
			refresh(picked.hostId);
			if (outcome === "stopped") {
				const retry = async () => {
					if (!await resumeSource(from)) notify();
					refresh(picked.hostId);
				};
				const notify = () => showGlobalToast(t("moveSession.notResumed"), undefined, {
					tone: "error", action: { label: t("command.resumeAgent"), run: () => void retry() },
				});
				notify();
			}
		},
		dismiss: () => clearMove(key),
	};
}

/**
 * Moves a project's live sessions to target one at a time, the orchestrator
 * first so each worker reports to it there, and stops at the first that does
 * not move. Turns in progress are stopped. Issue intake follows the project.
 */
export function useMoveProject() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	return async (workspace: WorkspaceSummary, target: MoveTarget) => {
		const sourceHost: HostId = workspace.hostId ?? LOCAL_HOST;
		const sourceLabel = sourceHost === LOCAL_HOST ? t("remote.thisComputer") : labelForHost(sourceHost) ?? sourceHost;
		const refresh = () => {
			void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(workspace.hostId) });
			void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(target.hostId === LOCAL_HOST ? undefined : target.hostId) });
			void queryClient.invalidateQueries({ queryKey: ["session-moved-to"] });
		};
		// What did not carry over with the sessions that moved; their own banners are gone by the end.
		const warnings: string[] = [];
		const stopped = (title: string, body: string) => {
			refresh();
			showGlobalToast(title, [body, ...warnings].join("\n"), { tone: "error", durationMs: 0, dismissible: true });
		};
		const moveOne = (session: WorkspaceSession, title: string) => new Promise<string | undefined>((resolve) => {
			const key = moveKey(session.hostId, session.id);
			const phase = useMoveStore.getState().moves[key]?.phase;
			if (phase === "waiting" || phase === "moving") return resolve(t("moveProject.alreadyMoving"));
			// An offline host has no client.
			const client = (hostId: string | undefined, label: string) => {
				try {
					return clientForSessionHost(hostId);
				} catch {
					throw new AoError("HOST_UNREACHABLE", `${label} is not reachable`);
				}
			};
			let input: MoveInput;
			try {
				input = {
					source: { client: client(session.hostId, sourceLabel), hostId: sourceHost, sessionId: session.id, label: sourceLabel, agent: session.provider },
					target: { client: client(target.hostId === LOCAL_HOST ? undefined : target.hostId, target.label), hostId: target.hostId, label: target.label, projectId: target.projectId },
				};
			} catch (error) {
				return resolve((error as Error).message);
			}
			void runMove(key, input, {
				stopTurn: true,
				title,
				// A move whose source was not marked keeps its banner, which offers Retry.
				onDone: (result) => {
					warnings.push(...(result.warnings ?? []));
					if (!result.committed) return resolve(result.commitError ?? "");
					clearMove(key);
					resolve(undefined);
				},
				onFail: (error) => resolve(error.message),
				onCancel: (error) => resolve(error.message),
			});
		});

		const from: ProjectRef = { hostId: sourceHost, projectId: workspace.id };
		const to: ProjectRef = { hostId: target.hostId, projectId: target.projectId };
		// Intake stops here first, so it starts no worker that this move leaves behind.
		const intake = await pauseIntake(from, to);
		if (intake === null) return stopped(t("moveProject.incomplete", { project: workspace.name }), t("moveProject.intakeNotPaused", { host: sourceLabel }));
		// The project stays here in part, so its intake runs here again.
		const restore = async () => {
			if (!intake) return;
			const off = await readProject(to).then(({ project }) => !project.config?.trackerIntake?.enabled, () => false);
			if (off) await setIntake(from, intake).catch(() => undefined);
		};
		const moved = new Set<string>();
		// Each pass reads the sessions afresh, so a worker that intake started just before it stopped moves too.
		for (;;) {
			const sessions = (await liveSessions(workspace).catch(() => undefined))?.filter((session) => !moved.has(session.id));
			if (!sessions) {
				await restore();
				return stopped(t("moveProject.incomplete", { project: workspace.name }), `${sourceLabel} is not reachable`);
			}
			if (sessions.length === 0) break;
			const total = moved.size + sessions.length;
			for (const session of sessions) {
				const failure = await moveOne(session, t("moveProject.progress", { project: workspace.name, done: moved.size + 1, total, title: session.title }));
				if (failure !== undefined) {
					await restore();
					return stopped(t("moveProject.failed", { done: moved.size, total }), t("moveProject.failedBody", { title: session.title, message: failure }));
				}
				moved.add(session.id);
			}
		}
		let intakeMoved = true;
		if (intake) {
			// A lost answer may hide a write that landed, so the destination is asked before intake turns back on here.
			const there = await setIntake(to, intake).then(
				() => true,
				() => readProject(to).then(({ project }) => project.config?.trackerIntake?.enabled === true, () => undefined),
			);
			if (there === false) await restore();
			intakeMoved = there === true && await setIntake(from, { ...intake, enabled: false }).then(() => true, () => false);
		}
		refresh();
		const note = !intakeMoved ? t("moveProject.intakeFailed", { host: target.label }) : intake ? t("moveProject.intakeMoved", { host: target.label }) : undefined;
		const done = t("moveProject.done", { project: workspace.name, host: target.label });
		if (warnings.length === 0) return showGlobalToast(done, note, intakeMoved ? "success" : "error");
		showGlobalToast(done, [note, ...warnings].filter(Boolean).join("\n"), { tone: intakeMoved ? "success" : "error", durationMs: 0, dismissible: true });
	};
}

/** The project's live sessions on its own computer, the orchestrator first. */
async function liveSessions(workspace: WorkspaceSummary): Promise<WorkspaceSession[]> {
	const { data, error } = await clientForSessionHost(workspace.hostId).GET("/api/v1/sessions", { params: { query: { project: workspace.id, active: true } } });
	if (error || !data) throw error ?? new AoError("SESSIONS_UNAVAILABLE", `the sessions of ${workspace.id} are not available`);
	return data.sessions
		.map((session) => ({ ...toWorkspaceSession(session, workspace), hostId: workspace.hostId }))
		.filter(sessionIsActive)
		.sort((a, b) => Number(isOrchestratorSession(b)) - Number(isOrchestratorSession(a)));
}

type ProjectRef = { hostId: HostId; projectId: string };
type Intake = NonNullable<NonNullable<Project["config"]>["trackerIntake"]>;

async function readProject(at: ProjectRef) {
	const client = clientForSessionHost(at.hostId === LOCAL_HOST ? undefined : at.hostId);
	const { data, error } = await client.GET("/api/v1/projects/{id}", { params: { path: { id: at.projectId } } });
	if (error || data?.status !== "ok") throw error ?? new AoError("PROJECT_UNAVAILABLE", `project ${at.projectId} is not available`);
	return { client, project: data.project as Project };
}

/** Replaces a project's issue intake settings and keeps its other settings. */
async function setIntake(at: ProjectRef, intake: Intake): Promise<void> {
	const { client, project } = await readProject(at);
	const { error } = await client.PUT("/api/v1/projects/{id}", {
		params: { path: { id: project.id } },
		body: { displayName: project.name, config: { ...project.config, trackerIntake: intake } },
	});
	if (error) throw error;
}

/** Save the destination in the same write that pauses intake. Only that move can resume it. */
async function pauseIntake(at: ProjectRef, to: ProjectRef): Promise<Intake | null | undefined> {
	try {
		const intake = (await readProject(at)).project.config?.trackerIntake;
		if (!intake?.enabled && !intake?.moveHostId) return undefined;
		const hostId = to.hostId === LOCAL_HOST
			? (await clientForSessionHost(undefined).GET("/api/v1/identity")).data?.hostId
			: to.hostId;
		if (!hostId) return null;
		if (!intake.enabled) {
			if (intake.moveHostId !== hostId || intake.moveProjectId !== to.projectId) return null;
			return { ...intake, enabled: true, moveHostId: undefined, moveProjectId: undefined };
		}
		await setIntake(at, { ...intake, enabled: false, moveHostId: hostId, moveProjectId: to.projectId });
		return intake;
	} catch {
		return null;
	}
}

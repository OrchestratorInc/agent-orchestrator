import { useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { clientForSessionHost, labelForHost } from "../lib/host-clients";
import { LOCAL_HOST, type HostId } from "../lib/hosts";
import { askMove, clearMove, moveKey, moveShown, runMove, useMoveStore, type MoveTarget } from "../lib/move-runner";
import { cancelMove, commitMove, type MoveResult } from "../lib/host-move";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { projectsWithRepo } from "../lib/repo-hosts";
import { useUiStore } from "../stores/ui-store";
import { isOrchestratorSession, sessionIsActive, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { useConnectedHosts } from "./useHostConnection";
import { useRemoteWorkspaces, useWorkspaceQuery, workspaceQueryKeyForHost } from "./useWorkspaceQuery";

type Project = components["schemas"]["Project"];

/**
 * The other computers' projects for the repository of a session or project; a
 * computer can hold it more than once. orchestrator: that project runs one.
 * Disabled, it reads only what is already cached, so a closed menu neither
 * fetches nor subscribes. settled: every list has answered.
 */
export function useMoveTargets(session: { hostId?: string; workspaceId: string } | undefined, enabled = true) {
	const { t } = useTranslation();
	const on = enabled && Boolean(session);
	const localQuery = useWorkspaceQuery({ enabled: on, subscribed: on, includeCloud: false });
	const remoteQuery = useRemoteWorkspaces({ enabled: on, subscribed: on });
	const connected = useConnectedHosts();
	const local = localQuery.data ?? [];
	const remote = remoteQuery.data ?? [];
	const answered = new Set([...remoteQuery.loadedProjectHostIds, ...remoteQuery.failedHostIds]);
	const settled = (localQuery.data !== undefined || localQuery.isError) && connected.every((hostId) => answered.has(hostId));
	if (!session) return { targets: [], settled };
	const sourceHost = session.hostId ?? LOCAL_HOST;
	const workspaces = sourceHost === LOCAL_HOST ? local : remote.filter((workspace) => workspace.hostId === sourceHost);
	const repoKey = workspaces.find((workspace) => workspace.id === session.workspaceId)?.repoKey;
	const runsOrchestrator = (hostId: string, projectId: string) =>
		(hostId === LOCAL_HOST ? local : remote.filter((workspace) => workspace.hostId === hostId))
			.find((workspace) => workspace.id === projectId)?.sessions.some((other) => isOrchestratorSession(other) && sessionIsActive(other)) ?? false;
	const targets: (MoveTarget & { projectName: string; orchestrator: boolean })[] = projectsWithRepo(local, remote, repoKey)
		.filter((project) => project.hostId !== sourceHost)
		.map((project) => ({
			...project,
			label: project.hostId === LOCAL_HOST ? t("remote.thisComputer") : labelForHost(project.hostId) ?? project.hostId,
			orchestrator: runsOrchestrator(project.hostId, project.projectId),
		}));
	return { targets, settled };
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

	const start = (target: MoveTarget, options: { afterTurn?: boolean; stopTurn?: boolean } = {}) => {
		const from = connected(sourceLabel(), source);
		const to = from && connected(target.label, () => destination(target));
		if (!from || !to) return;
		void runMove(key, { source: from, target: to }, {
			...options,
			title: session.title,
			onDone: (result: MoveResult) => {
				refresh(target.hostId);
				// Not marked moved here yet: the banner offers Retry; away from it, say so.
				if (!result.committed) {
					if (!moveShown(key)) showGlobalToast(t("moveSession.toastFailed", { title: session.title }), result.commitError, "error");
					return;
				}
				clearMove(key);
				const title = t("moveSession.toastDone", { host: target.label });
				const summary = result.resumed ? undefined : t("moveSession.summaryBody");
				// Watching the session: follow it there. Elsewhere: a toast that can open it.
				if (moveShown(key)) {
					open(target, result.sessionId);
					showGlobalToast(title, summary, "success");
				} else {
					showGlobalToast(title, summary ?? session.title, { tone: "success", action: { label: t("moveSession.open"), run: () => open(target, result.sessionId) } });
				}
			},
			onFail: (error) => {
				refresh(target.hostId);
				if (!moveShown(key)) showGlobalToast(t("moveSession.toastFailed", { title: session.title }), error.message, "error");
			},
		});
	};
	const target = (): MoveTarget | undefined => {
		const move = useMoveStore.getState().moves[key];
		return move && { hostId: move.targetHostId, projectId: move.targetProjectId, label: move.targetLabel };
	};

	return {
		key,
		start,
		/** Moves now, or asks first when Claude is in the middle of a turn. */
		choose: (picked: MoveTarget) => {
			const state = session.activity?.state;
			if (state === "active" || state === "blocked") askMove(key, picked, session.title);
			else start(picked);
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
			clearMove(key);
			refresh(picked.hostId);
			open(picked, result.sessionId);
		},
		/** Drops an unconfirmed move so the session runs here again. */
		keepHere: async (transferId: string | undefined) => {
			const from = transferId ? connected(sourceLabel(), source) : undefined;
			if (transferId && !from) return;
			if (transferId && from) await cancelMove(from, transferId);
			clearMove(key);
			refresh(target()?.hostId ?? LOCAL_HOST);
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
		const sessions = workspace.sessions.filter(sessionIsActive)
			.sort((a, b) => Number(isOrchestratorSession(b)) - Number(isOrchestratorSession(a)));
		for (const [index, session] of sessions.entries()) {
			const key = moveKey(session.hostId, session.id);
			const failure = await new Promise<string | undefined>((resolve) => {
				const phase = useMoveStore.getState().moves[key]?.phase;
				if (phase === "waiting" || phase === "moving") return resolve(t("moveProject.alreadyMoving"));
				let to;
				try {
					to = { client: clientForSessionHost(target.hostId === LOCAL_HOST ? undefined : target.hostId), hostId: target.hostId, label: target.label, projectId: target.projectId };
				} catch {
					return resolve(`${target.label} is not reachable`);
				}
				void runMove(key, {
					source: { client: clientForSessionHost(session.hostId), hostId: sourceHost, sessionId: session.id, label: sourceLabel, agent: session.provider },
					target: to,
				}, {
					stopTurn: true,
					title: t("moveProject.progress", { project: workspace.name, done: index + 1, total: sessions.length, title: session.title }),
					// A move whose source was not marked keeps its banner, which offers Retry.
					onDone: (result) => {
						if (!result.committed) return resolve(result.commitError ?? "");
						clearMove(key);
						resolve(undefined);
					},
					onFail: (error) => resolve(error.message),
				});
			});
			if (failure !== undefined) {
				refresh();
				showGlobalToast(t("moveProject.failed", { done: index, total: sessions.length }), t("moveProject.failedBody", { title: session.title, message: failure }), { tone: "error", durationMs: 0, dismissible: true });
				return;
			}
		}
		const intake = await moveIntake({ hostId: sourceHost, projectId: workspace.id }, target).catch(() => undefined);
		refresh();
		const note = intake === undefined ? t("moveProject.intakeFailed", { host: target.label }) : intake ? t("moveProject.intakeMoved", { host: target.label }) : undefined;
		showGlobalToast(t("moveProject.done", { project: workspace.name, host: target.label }), note, intake === undefined ? "error" : "success");
	};
}

/**
 * Turns issue intake off for the source project and on, with the same
 * settings, for the destination's. Returns false when intake was not on.
 */
async function moveIntake(source: { hostId: HostId; projectId: string }, target: MoveTarget): Promise<boolean> {
	const read = async (hostId: HostId, id: string) => {
		const client = clientForSessionHost(hostId === LOCAL_HOST ? undefined : hostId);
		const { data, error } = await client.GET("/api/v1/projects/{id}", { params: { path: { id } } });
		if (error || data?.status !== "ok") throw error ?? new Error(`project ${id} is not available`);
		return { client, project: data.project as Project };
	};
	const write = async (side: Awaited<ReturnType<typeof read>>, config: NonNullable<Project["config"]>) => {
		const { error } = await side.client.PUT("/api/v1/projects/{id}", { params: { path: { id: side.project.id } }, body: { displayName: side.project.name, config } });
		if (error) throw error;
	};
	const from = await read(source.hostId, source.projectId);
	const intake = from.project.config?.trackerIntake;
	if (!intake?.enabled) return false;
	const to = await read(target.hostId, target.projectId);
	await write(from, { ...from.project.config, trackerIntake: { ...intake, enabled: false } });
	await write(to, { ...to.project.config, trackerIntake: { ...intake, enabled: true } });
	return true;
}

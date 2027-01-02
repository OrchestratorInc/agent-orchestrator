import { useEffect, useRef } from "react";
import { useMutation, useMutationState, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { CLOUD_PROJECT_KIND, isProjectBotWorkspace, type WorkspaceSession } from "../types/workspace";
import { cloudSessionsQueryKey, workspaceQueryKeyForHost, type WorkspaceScope } from "./useWorkspaceQuery";
import { spawnCloudOrchestrator } from "../lib/cloud-orchestrator";
import {
	isChatPreflightError,
	resumeOrchestrator,
	spawnOrchestrator,
	type OrchestratorSpawnSource,
} from "../lib/spawn-orchestrator";
import { formatOrchestratorStartupError } from "../lib/orchestrator-startup-error";
import { addRendererExceptionStep, captureRendererException } from "../lib/telemetry";
import { useUiStore } from "../stores/ui-store";
import { useCanResumeAgent } from "./useCanResumeAgent";
import { openRemoteOrchestrator } from "../lib/remote-orchestrator";
import { apiErrorCode } from "../lib/api-client";
import { sessionUiKey } from "../lib/hosts";
import { projectNavigateTarget, sessionNavigateTarget } from "../lib/navigate-to-session";
import { showsSavedProject } from "../lib/sidebar-snapshot";
import { useConnectedHosts } from "./useHostConnection";
import { startsInPlace } from "../lib/cloud-offering";
import type { CloudCpSession } from "../lib/cloud-cp";
import { useOrchestratorMode } from "./useOrchestratorMode";
import { projectBotTarget, showsInV2 } from "../components/projectbots/ProjectBotsSidebar";

function isCachedFreestyleSession(queryClient: QueryClient, sessionId: string): boolean {
	return queryClient.getQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey })
		.some(([, sessions]) => sessions?.some((session) => session.id === sessionId && startsInPlace(session.sandboxProvider)));
}

export function useProjectOrchestratorAction({
	projectId,
	project,
	orchestrator,
	source,
	sessionId,
	hostId,
}: {
	projectId?: string;
	project?: WorkspaceScope["project"];
	orchestrator?: WorkspaceSession;
	source: OrchestratorSpawnSource;
	sessionId?: string;
	hostId?: string;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const connectedHosts = useConnectedHosts();
	const hostConnected = !hostId || connectedHosts.includes(hostId);
	const mutationKey = hostId ? ["project-orchestrator-open", hostId, projectId] : ["project-orchestrator-open", projectId];
	const routeKey = `${hostId ?? "local"}/${projectId ?? ""}/${sessionId ?? ""}`;
	const activeRoute = useRef<string | null>(routeKey);
	activeRoute.current = routeKey;
	useEffect(() => {
		activeRoute.current = routeKey;
		return () => { activeRoute.current = null; };
	}, [routeKey]);
	const projectKey = projectId ? sessionUiKey(projectId, hostId) : undefined;
	const isProjectRestarting = useUiStore((state) => projectKey ? state.restartingProjectIds.has(projectKey) : false);
	const isProvisioning = useUiStore((state) => projectKey ? state.provisioningProjectIds.has(projectKey) : false);
	const canResumeOrchestrator = useCanResumeAgent(orchestrator, hostId);
	const orchestratorMode = useOrchestratorMode();
	const opensBotView = Boolean(project && isProjectBotWorkspace(project) && showsInV2(project, orchestratorMode));
	const startupError = useUiStore((state) => projectKey ? state.orchestratorStartupErrors[projectKey] : undefined);
	const setStartupError = useUiStore((state) => state.setOrchestratorStartupError);
	const previousProject = useRef({ projectId, hostId });
	useEffect(() => {
		const previous = previousProject.current;
		if (previous.projectId && (previous.projectId !== projectId || previous.hostId !== hostId)) {
			setStartupError(previous.projectId, null, previous.hostId);
		}
		previousProject.current = { projectId, hostId };
	}, [hostId, projectId, setStartupError]);
	useEffect(() => {
		if (projectId && orchestrator && startupError) setStartupError(projectId, null, hostId);
	}, [hostId, projectId, orchestrator, startupError, setStartupError]);
	const mutations = useMutationState({
		filters: { mutationKey, exact: true },
		select: (mutation) => ({ status: mutation.state.status, error: mutation.state.error }),
	});
	const isSpawning = mutations.some((mutation) => mutation.status === "pending");
	const resumableOrchestrator =
		orchestrator && canResumeOrchestrator && project?.kind !== CLOUD_PROJECT_KIND
			? orchestrator
			: undefined;
	const latest = mutations.at(-1);
	const error = (!orchestrator || resumableOrchestrator) && !isSpawning && latest?.status === "error" ? latest.error : null;
	const spawnError = formatOrchestratorStartupError(
		error ? (error instanceof Error ? error.message : t("shell.couldNotSpawn")) : startupError ?? "",
	);
	const mutation = useMutation({
		mutationKey,
		mutationFn: async (mode?: "tui") => {
			if (!projectId) return;
			setStartupError(projectId, null, hostId);
			// A known orchestrator opens at once; its composer shows the startup
			// shimmer while the resume runs, instead of the click waiting for it.
			const earlyResume = !hostId && resumableOrchestrator ? resumeOrchestrator(resumableOrchestrator.id) : undefined;
			if (earlyResume && resumableOrchestrator && activeRoute.current === routeKey) {
				void navigate(sessionNavigateTarget(projectId, resumableOrchestrator.id, hostId));
			}
			let openedSessionId: string;
			try {
				openedSessionId = hostId
					? await openRemoteOrchestrator(hostId, projectId, orchestrator, mode, false, source)
					: resumableOrchestrator
					? (await earlyResume, resumableOrchestrator.id)
					: project?.kind === CLOUD_PROJECT_KIND
						? await spawnCloudOrchestrator(queryClient, projectId)
						: await spawnOrchestrator(projectId, source, false, mode);
			} catch (cause) {
				if (apiErrorCode(cause) !== "AGENT_REQUIRED" || activeRoute.current !== routeKey) throw cause;
				useUiStore.getState().openProjectSettings(projectId, { hostId, section: "agents" });
				return;
			}
			await queryClient.invalidateQueries({
				queryKey: project?.kind === CLOUD_PROJECT_KIND ? cloudSessionsQueryKey : workspaceQueryKeyForHost(hostId),
			});
			setStartupError(projectId, null, hostId);
			// A completed request belongs to its original route, even if this
			// component survived a project or session change while it was pending.
			if (!earlyResume && activeRoute.current === routeKey) {
				const opening = navigate(sessionNavigateTarget(projectId, openedSessionId, hostId));
				// A Freestyle orchestrator starts in place: the open stays pending
				// until its route has rendered, so the board's starting view hands
				// straight over to the session instead of showing the board between.
				if (project?.kind === CLOUD_PROJECT_KIND && isCachedFreestyleSession(queryClient, openedSessionId)) await opening;
			}
		},
		onError: (cause) => {
			void captureRendererException(cause, {
				source: "orchestrator-open", operation: "open_orchestrator",
				surface: sessionId ? "session_detail" : "project_board", project_id: projectId,
			});
		},
	});
	const openOrchestrator = (mode?: "tui") => {
		if (!projectId || !hostConnected || isProjectRestarting || isProvisioning) return;
		// Read the cache synchronously as well as disabling both rendered copies.
		// Two clicks in the same render must still produce just one request.
		if (queryClient.isMutating({ mutationKey, exact: true })) return;
		void addRendererExceptionStep("Orchestrator open requested", {
			source: "orchestrator-open", operation: "open_orchestrator",
			surface: sessionId ? "session_detail" : "project_board", project_id: projectId,
		});
		// The orchestrator's page resumes it itself (ensure-chat), so it opens at once.
		if (opensBotView && orchestrator && !mode) {
			void navigate(projectBotTarget({ id: projectId, hostId }));
		} else if (source === "sidebar" && showsSavedProject(projectId, hostId)) {
			void navigate(orchestrator ? sessionNavigateTarget(projectId, orchestrator.id, hostId)
				: hostId ? projectNavigateTarget(projectId, hostId)
				: { to: "/projects/$projectId", params: { projectId }, search: { cloud: project?.kind === CLOUD_PROJECT_KIND } });
		} else if (resumableOrchestrator) {
			mutation.mutate(mode);
		} else if (orchestrator) {
			void navigate(sessionNavigateTarget(projectId, orchestrator.id, hostId));
		} else if (project) {
			mutation.mutate(mode);
		}
	};
	const openNewTask = () => {
		if (projectId && hostConnected && !isProjectRestarting && !isProvisioning) useUiStore.getState().requestNewTask(projectId, hostId);
	};
	return { projectId, hostId, orchestrator, isSpawning, isProjectRestarting, isProvisioning, spawnError,
		canCreateAsTui: isChatPreflightError(error), openOrchestrator, openNewTask };
}

export type ProjectOrchestratorAction = ReturnType<typeof useProjectOrchestratorAction>;

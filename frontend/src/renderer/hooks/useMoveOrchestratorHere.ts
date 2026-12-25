import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { projectAdditionalRepos } from "../lib/cloud-project-repos";
import { CloudCpError } from "../lib/cloud-cp";
import { withMoveStateText } from "../lib/cloud-move-state";
import { cloudWorkerStartingDelay, isCloudWorkerNotReady } from "../lib/cloud-worker-starting";
import { clientForSessionHost } from "../lib/host-clients";
import { LOCAL_HOST } from "../lib/hosts";
import { artifactDownloader } from "../lib/move-artifacts";
import { unsettledMoveHereKey, useMovedHereStore, useUnfinishedMoveStore, useUnsettledMoveHereStore } from "../lib/move-finish";
import { localHarness, MOVE_LOOSE_FILES, MoveError, type MoveHereResult, moveSessionHere, type MoveStep, stepsReaching } from "../lib/move-session";
import { useWantedLinks } from "../lib/project-links";
import { repoKey } from "../lib/repo-key";
import { LAST_CLONE_DESTINATION_KEY } from "../components/CloneRepositoryDialog";
import { isOrchestratorSession, sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { useAgentReadinessQuery } from "./useAgentReadinessQuery";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { useLocalPlace } from "./useOrchestratorPlaces";
import { MOVE_STEPS } from "./useSessionMove";
import { cloudProjectsQueryKey, cloudSessionsQueryKey, useCloudProjectsQuery, useWorkspaceQuery, workspaceQueryKeyForHost } from "./useWorkspaceQuery";

/**
 * An orchestrator's move from Cloud to this computer: into its own project
 * here, or a clone of its repository when it has none. The same steps as a
 * worker's move, with the same way back when one fails: until it runs here,
 * Cloud's goes on; after that, Try again finishes the move under its id.
 */
export function useMoveOrchestratorHere(session: WorkspaceSession, orgId: string) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { client: cloud, baseUrl, userId } = useCloudCp();
	const offering = useCloudOffering(true, orgId);
	const cloudProjects = useCloudProjectsQuery();
	const workspaces = useWorkspaceQuery().data ?? [];
	const readiness = useAgentReadinessQuery();
	const want = useWantedLinks((state) => state.want);
	const localPlace = useLocalPlace(session.workspaceId);
	const [step, setStep] = useState<MoveStep>();
	const [steps, setSteps] = useState<MoveStep[]>(MOVE_STEPS);
	const [result, setResult] = useState<MoveHereResult>();
	const [error, setError] = useState<Error>();
	const [artifactsProgress, setArtifactsProgress] = useState<{ doneBytes: number; totalBytes: number }>();
	const moving = step !== undefined && !result && !error;
	const key = unsettledMoveHereKey(orgId, session.id);
	const saved = useRef(useUnsettledMoveHereStore.getState().moves[key]).current;
	const moveId = useRef(saved?.moveId ?? crypto.randomUUID()).current;
	const exportMove = useRef(saved?.exportMoveId);
	const unsettled = useRef(saved?.importUnsettled === true || Boolean(saved?.projectId));
	const cloned = useRef(saved?.projectId);

	const cloudWorkspace = workspaces.find((candidate) => candidate.id === session.workspaceId && candidate.kind === "cloud");
	const cloudProject = cloudProjects.data?.find((candidate) => candidate.id === session.workspaceId);
	const name = cloudWorkspace?.identity?.name || cloudProject?.displayName || session.workspaceName;
	const previewKey = ["move-here-preview", orgId, session.id, "orchestrator"];
	const preview = useQuery({
		queryKey: previewKey,
		queryFn: () => cloud.previewSessionMove(orgId, session.id, { looseFiles: true }).catch((failure: unknown) => {
			throw withMoveStateText(failure);
		}),
		// One that is not ready yet is asked again until it can answer.
		retry: (_failures, failure) => isCloudWorkerNotReady(failure),
		retryDelay: (_failures, failure) => cloudWorkerStartingDelay(1, failure),
		gcTime: 0,
	});
	const looseFiles = preview.data?.looseFiles;
	// The files shown when the person confirmed: the preview can be read again behind a running move.
	const agreedFiles = useRef<string | undefined>(undefined);
	const repositoryUrl = cloudProject?.repositoryUrl ?? "";
	const several = projectAdditionalRepos(cloudProject?.config).length > 0;
	const cloneParent = useRef(window.localStorage.getItem(LAST_CLONE_DESTINATION_KEY) || "~/ao/projects").current;
	const runsHere = workspaces.find((candidate) => candidate.id === localPlace)?.sessions.some((other) => isOrchestratorSession(other) && sessionIsActive(other) && !other.moveStarted) ?? false;
	const agent = readiness.data?.agents.find((candidate) => candidate.id === localHarness(session.provider));
	const loading = preview.isPending || cloudProjects.isPending;
	const finishing = step !== undefined || Boolean(saved?.projectId);
	const unavailable = loading || finishing
		? undefined
		: preview.error
			? preview.error instanceof CloudCpError && (preview.error.status === 0 || preview.error.status >= 500) ? t("moveHere.sandboxUnreachable") : preview.error.message
			: runsHere
				? t("orchestratorMove.runsHere")
				: agent?.effectiveReadiness === "not_ready"
					? t("moveHere.agentNotSetUp", { agent: agent.label })
					: !localPlace && (!repositoryUrl || several) ? t("orchestratorMove.noProjectHere") : undefined;
	const ready = !loading && !unavailable;

	const start = async (): Promise<MoveHereResult | undefined> => {
		if (!ready) return undefined;
		const projectId = cloned.current ?? localPlace;
		if (step === undefined) {
			agreedFiles.current = looseFiles?.id;
			setSteps([...(projectId ? [] : ["clone" as const]), ...MOVE_STEPS.flatMap((item) => (item === "import" && preview.data?.artifacts?.files ? ["artifacts" as const, item] : [item]))]);
		}
		setArtifactsProgress(undefined);
		setError(undefined);
		setResult(undefined);
		// What a relaunch needs to finish this move.
		const keep = (change: { projectId?: string; exportMoveId?: string; importUnsettled?: boolean }) => {
			const next = { ...useUnsettledMoveHereStore.getState().moves[key], moveId, ...change };
			useUnsettledMoveHereStore.getState().set(key, next.projectId || next.exportMoveId ? next : undefined);
		};
		try {
			const moved = await moveSessionHere(
				{
					orgId,
					cloudSessionId: session.id,
					orchestrator: { cloudProjectId: session.workspaceId },
					...(projectId ? { projectId } : { clone: { remoteUrl: repositoryUrl, destinationParent: cloneParent, repoKey: repoKey(repositoryUrl) } }),
					...(agreedFiles.current ? { looseFilesId: agreedFiles.current } : {}),
					moveId,
					expectTranscript: Boolean(preview.data?.transcript),
					cloudKeepsArtifacts: offering.artifacts || Boolean(preview.data?.artifacts),
					...(exportMove.current ? { exportMoveId: exportMove.current } : {}),
					...(unsettled.current ? { importUnsettled: true } : {}),
					settings: { autoReview: false, terminateOnPrMerge: false, autoInjectReview: false, autoInjectCI: false },
				},
				{
					daemon: clientForSessionHost(LOCAL_HOST),
					cloud,
					onStep: (next) => {
						setSteps((current) => stepsReaching(current, next));
						setStep(next);
					},
					downloadArtifacts: artifactDownloader({ baseUrl, orgId, account: userId, sessionId: session.id, moveId, onProgress: setArtifactsProgress }),
					onCloned: (id) => {
						cloned.current = id;
					},
					onImport: (id) => {
						cloned.current = id;
						keep({ projectId: id, importUnsettled: true });
					},
					onImportUnsettled: () => {
						unsettled.current = true;
						keep({ importUnsettled: true });
					},
					onExportMove: (id) => {
						exportMove.current = id;
						keep({ exportMoveId: id });
					},
				},
			);
			useUnsettledMoveHereStore.getState().set(key, undefined);
			useMovedHereStore.getState().record(orgId, session.id, { projectId: moved.projectId, sessionId: moved.sessionId });
			// Its workers in Cloud reach it here through the link.
			want({ projectId: moved.projectId, cloudProjectId: session.workspaceId, orgId, accountId: userId });
			if (moved.deleteError) {
				useUnfinishedMoveStore.getState().add({ kind: "delete-cloud", orgId, cloudSessionId: session.id, accountId: userId, ...(moved.exportMoveId ? { exportMoveId: moved.exportMoveId } : {}) });
			}
			setResult(moved);
			return moved;
		} catch (failure) {
			const pending = failure instanceof MoveError && (failure.step === "import" || failure.step === "export") && failure.followUp !== undefined;
			if (!pending) {
				unsettled.current = false;
				useUnsettledMoveHereStore.getState().set(key, undefined);
			}
			// The list changed since it was shown: back to the start, with the new one.
			if (failure instanceof MoveError && failure.code === MOVE_LOOSE_FILES) {
				void queryClient.resetQueries({ queryKey: previewKey });
				setStep(undefined);
			}
			setError(failure instanceof Error ? failure : new AoError("SESSION_MOVE_FAILED", String(failure)));
			return undefined;
		} finally {
			void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(LOCAL_HOST) });
			void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
			void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
		}
	};

	return {
		step, steps, result, error, moving, loading, starting: isCloudWorkerNotReady(preview.failureReason), unavailable, ready, artifactsProgress, looseFiles, name, start,
		/** Its workers that keep running in Cloud. */
		workers: cloudWorkspace?.sessions.filter((other) => !isOrchestratorSession(other) && sessionIsActive(other)).length ?? 0,
	};
}

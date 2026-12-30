import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { LAST_CLONE_DESTINATION_KEY } from "../components/CloneRepositoryDialog";
import { apiErrorException } from "../lib/api-error-exception";
import { CloudCpError } from "../lib/cloud-cp";
import { gitRefusalText, withMoveStateText } from "../lib/cloud-move-state";
import { gitHubFullName, gitHubRepositoryNameFromFolder } from "../lib/cloud-project-repos";
import { clientForSessionHost } from "../lib/host-clients";
import { LOCAL_HOST } from "../lib/hosts";
import { artifactDownloader } from "../lib/move-artifacts";
import { unsettledMoveHereKey, useMovedHereStore, useUnfinishedMoveStore, useUnsettledMoveHereStore, wasCancelled, withdrawCancelReport } from "../lib/move-finish";
import { midTurn } from "../lib/move-runner";
import { CLOUD_BRANCH_FEATURE, CLOUD_MOVE_CANCEL_FEATURE, CLOUD_REPOSITORIES_FEATURE, localHarness, MOVE_LOOSE_FILES, MoveError, moveSessionHere, stepsReaching, type MoveHereResult, type MoveStep } from "../lib/move-session";
import { cloudOrchestratorState, CLOUD_ORCHESTRATOR_MOVE_FEATURE, carryOrchestratorState, localOrchestratorState } from "../lib/orchestrator-state";
import { repoKey } from "../lib/repo-key";
import { isOrchestratorSession, sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { useAgentReadinessQuery } from "./useAgentReadinessQuery";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { useMoveCancel, type EndedMove } from "./useMoveCancel";
import { useMoveProgress } from "./useMoveProgress";
import { orchestratorMoveCheckKey, useOrchestratorMoveCheck } from "./useOrchestratorMoveCheck";
import { MOVE_STEPS } from "./useSessionMove";
import { cloudSessionsQueryKey, useCloudProjectsQuery, workspaceQueryKeyForHost, workspaceQueryOptions } from "./useWorkspaceQuery";

/**
 * One Cloud session's move to this computer: where it goes, why it cannot
 * move, and the move itself. Shared by the Move to this computer dialog and
 * the dialog that moves a whole orchestrator.
 */
export function useMoveHere(session: WorkspaceSession, orgId: string, intoProjectId?: string) {
	const { t, i18n } = useTranslation();
	const queryClient = useQueryClient();
	const { client: cloudClient, baseUrl: cloudBaseUrl, userId } = useCloudCp();
	const offering = useCloudOffering(true, orgId);
	const cloudProjects = useCloudProjectsQuery();
	const localProjects = useQuery(workspaceQueryOptions);
	const readiness = useAgentReadinessQuery();
	const [step, setStep] = useState<MoveStep>();
	const [result, setResult] = useState<MoveHereResult>();
	const [error, setError] = useState<Error>();
	const [chosen, setChosen] = useState(intoProjectId);
	const [steps, setSteps] = useState<MoveStep[]>(MOVE_STEPS);
	const moving = step !== undefined && !result && !error;
	const { state: cancelState, run, cancel: cancelMove } = useMoveCancel();
	const cancelling = cancelState === "cancelling";
	const busy = moving || cancelling;
	const tooLate = cancelState === "too-late" || (moving && step === "complete");
	// A move whose import here may have started a session is kept past this
	// dialog, and past a quit, so reopening it finishes that move.
	const hereKey = unsettledMoveHereKey(orgId, session.id);
	const keptHere = useUnsettledMoveHereStore.getState().moves[hereKey];
	const storedHere = useRef(wasCancelled(keptHere?.moveId) ? undefined : keptHere).current;
	const cancelPending = useUnfinishedMoveStore((state) => state.moves.some((move) => move.kind === "cancel-here" && unsettledMoveHereKey(move.orgId, move.cloudSessionId) === hereKey));
	/** What a cancel says of the move: Cloud was asked for the session, under which id, and that a turn was running. */
	const facts = useRef<{ exportAsked: boolean; exportMoveId?: string; turn?: boolean }>({ exportAsked: storedHere !== undefined, exportMoveId: storedHere?.exportMoveId ?? storedHere?.newExportId }).current;
	// An import that may have started a session here; an export alone only lends its id.
	const savedHere = storedHere?.projectId ? storedHere : undefined;
	// An export Orchestrator Cloud is still running for this move: Try again waits on it.
	const exportMove = useRef<string | undefined>(storedHere?.exportMoveId);
	// Kept while Cloud may hold the session for it, so that Try again asks for the same export.
	const newExport = useRef<string | undefined>(storedHere?.newExportId);
	// An import of this move got no clear answer: a session may run here, so
	// every later attempt keeps Cloud's agent stopped until it is reconciled.
	// A saved project means an import was sent (onImport saves it just before
	// the request), and nothing settled it: it was saved with the flag, or by
	// a build that saved the flag only after a failed answer. Either way a
	// session may run here, so Cloud's agent stays stopped until Try again
	// reconciles it.
	const importUnsettled = useRef(storedHere?.importUnsettled === true || Boolean(storedHere?.projectId));
	const [exportRunning, setExportRunning] = useState(false);
	const [artifactsProgress, setArtifactsProgress] = useState<{ doneBytes: number; totalBytes: number }>();
	// One move per dialog: Try again reuses its id, so this computer returns
	// the session it already started instead of starting a second one.
	const moveId = useRef(storedHere?.moveId ?? crypto.randomUUID()).current;
	// A project the move cloned, or the one an earlier attempt imported into;
	// Try again moves into it instead of cloning or choosing again.
	const cloned = useRef<string | undefined>(savedHere?.projectId);
	// The folder the New project flow last cloned into, as it defaults to.
	const cloneParent = useRef(window.localStorage.getItem(LAST_CLONE_DESTINATION_KEY) || "~/ao/projects").current;
	const progress = useMoveProgress(moveId, moving && (step === "clone" || step === "import"));
	// Try again moves what the person confirmed, whatever the preview says by then.
	const confirmed = useRef<{ input: Parameters<typeof moveSessionHere>[0]; projectName: string; cancellable: boolean }>(undefined);

	const cloudProject = cloudProjects.data?.find((project) => project.id === session.workspaceId);
	const repositoryUrl = cloudProject?.repositoryUrl ?? "";
	const carriesRepositories = offering.features.includes(CLOUD_REPOSITORIES_FEATURE);
	const previewKey = ["move-here-preview", orgId, session.id, carriesRepositories];
	const readPreviewAgain = () => void queryClient.resetQueries({ queryKey: previewKey });
	const checkAgain = () => {
		readPreviewAgain();
		void queryClient.resetQueries({ queryKey: ["move-here-targets"] });
		void queryClient.resetQueries({ queryKey: orchestratorMoveCheckKey });
	};
	const preview = useQuery({
		queryKey: previewKey,
		queryFn: () => cloudClient!.previewSessionMove(orgId, session.id, { looseFiles: true, ...(carriesRepositories ? { repositories: true } : {}) }).catch((error: unknown) => {
			throw withMoveStateText(error);
		}),
		enabled: Boolean(cloudClient),
		retry: false,
		gcTime: 0,
	});
	const branch = preview.data?.branch ?? "";
	const repositories = preview.data?.repositories ?? [];
	const several = repositories.length > 1;
	const repoKeys = several ? repositories.map((candidate) => candidate.repoKey) : [repoKey(repositoryUrl)].filter(Boolean);
	const repo = repoKeys.join(" ");
	const repoName = new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(
		several ? repositories.map((candidate) => gitHubFullName(candidate.url) ?? candidate.repoKey) : repoKeys.map((key) => key.split("/").slice(1).join("/")),
	);
	const cloneName = several ? gitHubRepositoryNameFromFolder(cloudProject?.displayName ?? session.workspaceName) : repoName.split("/").at(-1) ?? repoName;
	// Refetched when a project is added here.
	const localProjectIds = (localProjects.data ?? []).map((project) => project.id).sort().join(",");
	const targets = useQuery({
		queryKey: ["move-here-targets", repo, branch, localProjectIds],
		queryFn: async () => {
			const { data, error: failure } = await clientForSessionHost(LOCAL_HOST).GET("/api/v1/sessions/move/targets", {
				params: { query: { repoKey: repoKeys, branch } },
			});
			if (failure || !data) throw apiErrorException(failure, "Could not look for a project here");
			if (several && !data.repositories) throw new AoError("SESSION_MOVE_DAEMON_OUTDATED", t("moveHere.repositoriesNeedUpdate"));
			return data;
		},
		enabled: Boolean(repo && branch) && step === undefined,
		retry: false,
		gcTime: 0,
	});
	const agent = readiness.data?.agents.find((candidate) => candidate.id === localHarness(session.provider));
	// The targets query stops once a move starts; a clone then changes its key, leaving it pending.
	const loading = Boolean(cloudClient) && (preview.isPending || cloudProjects.isPending || (step === undefined && Boolean(repo && branch) && targets.isPending));
	const candidates = targets.data?.targets ?? [];
	const target = candidates.find((candidate) => candidate.projectId === chosen) ?? candidates.find((candidate) => !candidate.refusal) ?? candidates[0];
	const orchestrator = isOrchestratorSession(session);
	const orchestratorHere = orchestrator && Boolean(target && localProjects.data?.find((project) => project.id === target.projectId)?.sessions.some((other) => isOrchestratorSession(other) && sessionIsActive(other)));
	const statePlaces = (projectId: string): Parameters<typeof carryOrchestratorState> => [cloudOrchestratorState(cloudClient!, orgId, session.workspaceId), localOrchestratorState(clientForSessionHost(LOCAL_HOST), projectId)];
	const movesOrchestrators = offering.features.includes(CLOUD_ORCHESTRATOR_MOVE_FEATURE);
	const check = useOrchestratorMoveCheck(
		orchestrator && movesOrchestrators && Boolean(cloudClient && target) && step === undefined && !savedHere,
		[orgId, session.workspaceId, target?.projectId],
		() => statePlaces(target?.projectId ?? ""),
	);
	// No project here has the repository: the move clones it first.
	const cloneInto = !loading && targets.isSuccess && candidates.length === 0 ? cloneParent : undefined;
	const unavailable = !cloudClient
		? t("move.signedOut")
		: loading
			? undefined
			: cancelPending && step === undefined
				? t("move.cancelPending", { title: session.title })
			: !offering.features.includes(CLOUD_BRANCH_FEATURE) || (orchestrator && !movesOrchestrators)
				? t("move.cloudNeedsUpdate")
				: preview.error
					? preview.error instanceof CloudCpError && (preview.error.status === 0 || preview.error.status >= 500)
						? t("moveHere.sandboxUnreachable")
						: preview.error.message
					: !repo
						? t("moveHere.noRepository")
						: agent?.effectiveReadiness === "not_ready"
							? t("moveHere.agentNotSetUp", { agent: agent.label })
							: targets.error
								? targets.error.message
								: // Finishing an earlier move replays it here; its own session may hold the branch.
									savedHere
									? undefined
									: orchestratorHere
										? t("moveProject.orchestratorThere", { host: t("remote.thisComputer") })
										: (target?.refusal && gitRefusalText(target.refusal.code, target.refusal.message)) ?? check.refusal;
	const ready = step !== undefined ? Boolean(cloudClient) : !loading && !check.loading && !unavailable && (savedHere !== undefined || target !== undefined || cloneInto !== undefined);
	const checkFailed = step === undefined && !loading && Boolean(preview.error || (unavailable && (targets.error || target?.refusal || check.refusal)));
	const changes = (preview.data?.changes ?? []).map((change) => (change.repository ? { ...change, path: `${change.repository}/${change.path}` } : change));
	const looseFiles = preview.data?.looseFiles;
	const transcript = ["claude-code", "codex", "opencode", "cursor"].includes(session.provider) ? preview.data?.transcript : undefined;
	const canCancel = confirmed.current?.cancellable === true && offering.features.includes(CLOUD_MOVE_CANCEL_FEATURE) && (!facts.exportAsked || facts.exportMoveId !== undefined);

	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(LOCAL_HOST) });
		void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
	};

	/** Whether Cancel has a move to end, not just the dialog to close. */
	const cancellable = canCancel && !tooLate && (moving || moveUnsettled(error));

	const cancel = async (): Promise<EndedMove | undefined> => {
		const ended = await cancelMove((failure = error) => {
			const { pushed, mayBePushed } = failure instanceof MoveError ? failure : {};
			return {
				kind: "cancel-here", orgId, cloudSessionId: session.id, moveId, accountId: userId, title: session.title, branch, pushed, mayBePushed: mayBePushed !== undefined,
				exportAsked: facts.exportAsked, exportMoveId: facts.exportMoveId, agentWorked: facts.turn && facts.exportAsked,
				...(steps.includes("clone") && cloned.current ? { cloned: { project: confirmed.current?.projectName ?? cloneName, path: homePath(cloneParent) } } : {}),
			};
		});
		if (ended) refresh();
		return ended;
	};

	/** projectId is where the rest of a batch already went. */
	const start = async (options: { projectId?: string } = {}): Promise<MoveHereResult | undefined> => {
		if (!ready || !cloudClient) return undefined;
		if (step === undefined) {
			const picked = chosen && !importUnsettled.current ? target?.projectId : undefined;
			const projectId = options.projectId ?? picked ?? cloned.current ?? target?.projectId;
			confirmed.current = {
				cancellable: targets.data?.cancellable === true,
				projectName: target?.name ?? cloneName,
				input: {
					orgId,
					cloudSessionId: session.id,
					...(projectId ? { projectId } : { clone: {
						remoteUrl: several ? repositories[0].url : repositoryUrl, destinationParent: cloneParent, repoKey: repo,
						...(several ? { workspace: { name: cloneName, remoteUrls: repositories.slice(1).map((candidate) => candidate.url) } } : {}),
					} }),
					...(several ? { repositories: true } : {}),
					...(looseFiles?.id ? { looseFilesId: looseFiles.id } : {}),
					moveId,
					cloudKeepsArtifacts: false,
					...(branch ? { branch } : {}),
					settings: {
						autoReview: session.autoReviewEnabled ?? false,
						terminateOnPrMerge: session.terminateOnPrMerge ?? (session.kind !== "orchestrator"),
						autoInjectReview: session.autoInjectReview ?? false,
						autoInjectCI: session.autoInjectCI ?? false,
					},
				},
			};
			setSteps([...(projectId ? [] : ["clone" as const]), ...MOVE_STEPS.flatMap((item) => (item === "import" && preview.data?.artifacts?.files ? ["artifacts" as const, item] : [item]))]);
		}
		const agreed = confirmed.current;
		if (!agreed) return undefined;
		// Cloud may have these only since the person confirmed.
		agreed.input.expectTranscript ||= Boolean(preview.data?.transcript);
		agreed.input.cloudKeepsArtifacts ||= offering.artifacts || Boolean(preview.data?.artifacts);
		facts.turn ||= midTurn(session);
		withdrawCancelReport({ kind: "cancel-here", orgId, cloudSessionId: session.id });
		setArtifactsProgress(undefined);
		setError(undefined);
		setResult(undefined);
		setExportRunning(false);
		// Keeps what a relaunch needs to finish this move: its id, a running
		// export and the project an import ran in.
		const keep = (change: { projectId?: string; exportMoveId?: string; newExportId?: string; importUnsettled?: boolean }) => {
			const next = { ...useUnsettledMoveHereStore.getState().moves[hereKey], moveId, ...change };
			useUnsettledMoveHereStore.getState().set(hereKey, next.projectId || next.exportMoveId || next.newExportId ? next : undefined);
		};
		// A build that named no export may have left one holding the session: only its answer says which.
		if (!exportMove.current && !(facts.exportAsked && facts.exportMoveId === undefined)) {
			newExport.current ??= crypto.randomUUID();
			facts.exportMoveId = newExport.current;
		}
		try {
			const moved = await run((signal) => moveSessionHere(
				{
					...agreed.input,
					...(exportMove.current ? { exportMoveId: exportMove.current } : {}),
					...(newExport.current ? { newExportId: newExport.current } : {}),
					...(importUnsettled.current ? { importUnsettled: true } : {}),
				},
				{
					daemon: clientForSessionHost(LOCAL_HOST),
					cloud: cloudClient,
					signal,
					...(orchestrator ? { carryOrchestrator: (projectId: string) => carryOrchestratorState(...statePlaces(projectId)) } : {}),
					onStep: (next) => {
						facts.exportAsked ||= next !== "clone";
						if (next === "stop") keep({ newExportId: newExport.current });
						setSteps((current) => stepsReaching(current, next));
						setStep(next);
					},
					downloadArtifacts: artifactDownloader({ baseUrl: cloudBaseUrl, orgId, account: userId, sessionId: session.id, moveId, onProgress: setArtifactsProgress, signal }),
					onCloned: (id) => {
						cloned.current = id;
						agreed.input.projectId = id;
					},
					// Saved before the request goes out, so a crash or reload while it
					// runs still reopens as unsettled. A definitive answer clears it.
					onImport: (projectId) => keep({ projectId, importUnsettled: true }),
					onImportUnsettled: () => {
						importUnsettled.current = true;
						cloned.current = useUnsettledMoveHereStore.getState().moves[hereKey]?.projectId ?? cloned.current;
						keep({ importUnsettled: true });
					},
					onExportMove: (id) => {
						exportMove.current = id;
						facts.exportMoveId = id ?? facts.exportMoveId;
						keep({ exportMoveId: id });
						if (!id) setExportRunning(false);
					},
					onExported: (id) => {
						newExport.current = id;
						facts.exportMoveId = id;
						keep({ newExportId: id });
					},
					onExportRunning: () => setExportRunning(true),
				},
			), () => true);
			if (!moved) return undefined;
			useUnsettledMoveHereStore.getState().set(hereKey, undefined);
			// The Cloud copy's card links here once it reads as moved away.
			useMovedHereStore.getState().record(orgId, session.id, { projectId: moved.projectId, sessionId: moved.sessionId });
			if (moved.deleteError) {
				// The session runs here; deleting the Cloud copy is retried until it lands.
				useUnfinishedMoveStore.getState().add({
					kind: "delete-cloud", orgId, cloudSessionId: session.id, accountId: userId, ...(moved.exportMoveId ? { exportMoveId: moved.exportMoveId } : {}),
				});
			}
			setResult(moved);
			return moved;
		} catch (failure) {
			// Kept only while the import here may have started a session, or
			// Orchestrator Cloud may still be running the export.
			const unsettled = failure instanceof MoveError && (failure.step === "import" || failure.step === "export") && failure.followUp !== undefined;
			if (!unsettled) {
				useUnsettledMoveHereStore.getState().set(hereKey, undefined);
				if (!(failure instanceof MoveError && failure.step === "import" && !failure.rolledBack)) newExport.current = undefined;
			}
			setExportRunning(false);
			if (failure instanceof MoveError && failure.code === MOVE_LOOSE_FILES) {
				readPreviewAgain();
				if (cloned.current) setChosen((current) => current ?? cloned.current);
				setStep(undefined);
			}
			setError(failure instanceof Error ? failure : new AoError("SESSION_MOVE_FAILED", String(failure)));
			return undefined;
		} finally {
			refresh();
		}
	};

	return {
		step, steps, result, error, moving, cancelling, busy, tooLate, savedHere, loading: loading || check.loading, unavailable, ready, checkFailed, checkAgain, exportRunning, artifactsProgress, progress,
		preview, branch, repoName, several, candidates, target, cloneInto, cloneName, cloneParent, setChosen, changes, looseFiles, transcript, canCancel, cancellable, start, cancel,
		projectName: () => confirmed.current?.projectName ?? "",
	};
}

/** Whether a failed move may have left its session in between, which only Try again or a cancel ends. */
export function moveUnsettled(error: Error | undefined): boolean {
	return error instanceof MoveError && error.followUp !== undefined;
}

function homePath(path: string): string {
	return path.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

export type MoveHere = ReturnType<typeof useMoveHere>;

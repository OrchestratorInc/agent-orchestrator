import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { useCloudBilling } from "./useCloudBilling";
import { useCloudCp } from "./useCloudCp";
import { useCloudGitHubAppRepositories } from "./useCloudGitHubAppRepositories";
import { useCloudOffering } from "./useCloudOffering";
import { useCloudOrg } from "./useCloudOrg";
import { useOrchestratorMoveCheck } from "./useOrchestratorMoveCheck";
import { useMoveCancel, type EndedMove } from "./useMoveCancel";
import { useMoveProgress } from "./useMoveProgress";
import { useProviderConnections } from "./useProviderConnections";
import { cloudProjectsQueryKey, cloudSessionsQueryKey, useCloudProjectsQuery, useCloudSessionsQuery, workspaceQueryKeyForHost } from "./useWorkspaceQuery";
import { apiErrorCode, apiErrorDetails } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { uploadCloudTranscript, uploadCloudTranscriptSidecar } from "../lib/cloud-attachments";
import { unsettledMoveKey, useUnfinishedMoveStore, useUnsettledMoveStore, wasCancelled, withdrawCancelReport } from "../lib/move-finish";
import { agentLabel } from "../lib/agent-options";
import { gitRefusalText, ofRepository } from "../lib/cloud-move-state";
import { CLOUD_AGENT_PROVIDERS, cloudAgentOffered, isCloudHarnessConnected } from "../lib/cloud-agents";
import { clientForSessionHost, labelForHost } from "../lib/host-clients";
import { LOCAL_HOST, type HostId } from "../lib/hosts";
import type { CloudCpBillingSummary } from "../lib/cloud-cp";
import { PLAN_REFUSAL_CODES } from "../lib/cloud-cp/client";
import { artifactUploader } from "../lib/move-artifacts";
import { midTurn } from "../lib/move-runner";
import { canManageBilling } from "../lib/cloud-offering";
import { canonicalGitHubUrl, CLOUD_WORKSPACE_LAYOUT, gitHubFullName, MAX_WORKSPACE_REPOSITORIES, repoDirName, workspaceRepositoriesProblem } from "../lib/cloud-project-repos";
import { CLOUD_ARTIFACTS_FEATURE, CLOUD_BRANCH_FEATURE, CLOUD_MOVE_CANCEL_FEATURE, CLOUD_REPOSITORIES_FEATURE, cloudHarness, matchCloudWorkspace, MoveError, moveSession, stepsReaching, type MoveDeps, type MoveNewProject, type MoveResult, type MoveStep, type MoveTarget, undoCarried } from "../lib/move-session";
import { carryOrchestratorState, CLOUD_ORCHESTRATOR_MOVE_FEATURE, cloudOrchestratorState, localOrchestratorState } from "../lib/orchestrator-state";
import { repoKey } from "../lib/repo-key";
import { additionalReposProblemMessage } from "../components/CloudAdditionalReposEditor";
import { isOrchestratorSession, type WorkspaceSession } from "../types/workspace";

/** The feature AO Cloud advertises once a moved session can resume its conversation. */
export const CLOUD_TRANSCRIPT_FEATURE = "session.transcriptImport";

export const MOVE_STEPS: MoveStep[] = ["stop", "export", "import", "complete"];

/** The daemon's refusal when origin turns down the Git credentials of the machine it runs on. */
const MOVE_ORIGIN_AUTH = "MOVE_ORIGIN_AUTH";
const MOVE_WRONG_BRANCH = "MOVE_WRONG_BRANCH";

// Stand-ins until the move is seeded (useSessionMove): no move runs then.
const NO_CLOUD_REQUEST: NonNullable<MoveDeps["cloudRequest"]> = Object.freeze({});
const NO_CREATED_PROJECT: { current: string | undefined } = Object.freeze({ current: undefined as string | undefined });

/** Whether someone has a valid GitHub token saved in Orchestrator Cloud (projects made before the GitHub App). */
function hasSavedGitHubToken(connections: { provider: string; validationState?: string }[] | undefined): boolean {
	return (connections ?? []).some((connection) => connection.provider === "github" && connection.validationState === "valid");
}

/**
 * Whether the organization has no plan that lets it start Orchestrator Cloud
 * sessions: self-serve billing applies, the org is not exempt, and the control
 * plane says its subscription is not entitled (no active or trialing plan). An
 * org on a contract, the internal plan or without billing is never refused
 * here; Cloud still decides when the session starts.
 */
export function moveNeedsPlan(selfServeBilling: boolean, summary: CloudCpBillingSummary | undefined): boolean {
	if (!selfServeBilling || !summary?.enabled || summary.exempt) return false;
	if (summary.billingMode !== undefined && summary.billingMode !== "self_serve") return false;
	return !summary.entitled;
}

/** Whether a failed move was refused by the organization's plan, which a plan change fixes. */
export function planRefused(error: unknown): boolean {
	return error instanceof MoveError && error.code !== undefined && PLAN_REFUSAL_CODES.has(error.code);
}

/**
 * One session's move to Orchestrator Cloud: what it would push, why it cannot
 * move, and the move itself. Shared by the Move to Orchestrator Cloud dialog
 * and the dialog that moves several sessions at once, so both check and move
 * exactly alike. start() resolves to the result, or undefined when the move
 * failed (error says why) or cannot start.
 */
export function useSessionMove(session: WorkspaceSession) {
	const { t, i18n } = useTranslation();
	const queryClient = useQueryClient();
	const { client: cloudClient, baseUrl: cloudBaseUrl, userId } = useCloudCp();
	const { org, isLoading: orgLoading } = useCloudOrg();
	const offering = useCloudOffering();
	const billing = useCloudBilling();
	const cloudProjects = useCloudProjectsQuery();
	const cloudSessions = useCloudSessionsQuery();
	const sourceHost: HostId = session.hostId ?? LOCAL_HOST;
	// A remote host's refusals and silence name the host, not "this computer".
	const hostLabel = sourceHost === LOCAL_HOST ? undefined : labelForHost(sourceHost) ?? sourceHost;
	const sourceErrorText = (code: string | undefined, message: string, details?: Record<string, unknown>): string => {
		if (code === MOVE_ORIGIN_AUTH && hostLabel) return t("move.originAuthOnHost", { host: hostLabel });
		if (code !== MOVE_WRONG_BRANCH || typeof details?.branch !== "string") return gitRefusalText(code, message, details);
		return ofRepository(details, t("move.unpushedBranch", { branch: details.branch }));
	};
	const [step, setStep] = useState<MoveStep>();
	const [result, setResult] = useState<MoveResult>();
	const [error, setError] = useState<MoveError | Error>();
	const [artifactsProgress, setArtifactsProgress] = useState<{ doneBytes: number; totalBytes: number }>();
	const moving = step !== undefined && !result && !error;
	const cancelling = useMoveCancel();
	/** What a cancel says of the move: its last step, that a turn was running, and the Cloud project it made. */
	const facts = useRef<{ step?: MoveStep; turn?: boolean; project?: string }>({}).current;
	// A move whose Cloud create was sent and not settled is kept past this
	// dialog, and past a quit, so reopening it finishes that move under the same
	// id instead of starting a second Cloud session. A move for another
	// organization or account is left alone.
	const attemptKey = unsettledMoveKey(session.hostId, session.id);
	const storedAttempt = useRef(useUnsettledMoveStore.getState().moves[attemptKey]).current;
	const cancelPending = useUnfinishedMoveStore((state) => state.moves.some((move) => move.kind === "cancel" && unsettledMoveKey(move.host, move.sessionId) === attemptKey));
	// The saved move counts only once the organization and account are known
	// and both are its own: while they load, they say nothing.
	const identityKnown = Boolean(org && userId);
	const saved =
		storedAttempt && !wasCancelled(storedAttempt.moveId) && identityKnown && storedAttempt.orgId === org?.id && (!storedAttempt.accountId || storedAttempt.accountId === userId)
			? storedAttempt
			: undefined;
	// One move per dialog: Try again reuses its id and Cloud request, so a
	// Cloud session whose response was lost is returned instead of duplicated.
	// A move whose export pushed the session and did not finish keeps its id
	// on this computer too. Seeded once, when the organization and account are
	// known, so a saved move of another one is never taken up; nothing moves
	// before then (target waits for it). A cancelled move's id is never used again.
	const seed = useRef<{
		moveId: string;
		cloudRequest: NonNullable<MoveDeps["cloudRequest"]>;
		// A Cloud project the move created; Try again moves into it instead of
		// creating another. An earlier move being finished goes to the project
		// its request names.
		createdProject: { current: string | undefined };
	}>(undefined);
	if (identityKnown && (!seed.current || (!moving && !cancelling.state && wasCancelled(seed.current.moveId)))) {
		const started = wasCancelled(session.moveStarted) ? undefined : session.moveStarted;
		seed.current = {
			moveId: saved?.moveId ?? started ?? crypto.randomUUID(),
			// A move taken up from session.moveStarted alone has no saved create:
			// any create it sent was refused (an unsettled one is saved before it
			// is sent). Its Cloud request gets a fresh key, as a refused create's
			// retry does, since reusing that key with a new body is refused.
			cloudRequest: saved
				? { current: saved.request, key: saved.key, pushed: saved.pushed, artifacts: saved.artifacts, agentWasRunning: saved.agentWasRunning, createUnsettled: true }
				: started
					? { key: crypto.randomUUID() }
					: {},
			createdProject: { current: seed.current?.createdProject.current ?? saved?.projectId ?? saved?.request.projectId },
		};
	}
	const seeded = seed.current;
	const moveId = seeded?.moveId ?? "";
	const cloudRequest = seeded?.cloudRequest ?? NO_CLOUD_REQUEST;
	const createdProject = seeded?.createdProject ?? NO_CREATED_PROJECT;
	const progress = useMoveProgress(moveId, moving && step === "export", sourceHost);
	const [steps, setSteps] = useState<MoveStep[]>(MOVE_STEPS);
	// Finishing an earlier move needs neither a new preview nor its checks.
	const finishing = step !== undefined || Boolean(saved);

	const sourceRepo = useQuery({
		queryKey: ["move-source-repo", sourceHost, session.workspaceId],
		queryFn: async () => {
			const project = (await clientForSessionHost(sourceHost).GET("/api/v1/projects/{id}", { params: { path: { id: session.workspaceId } } })).data?.project;
			return { key: repoKey(projectRepo(project)), ...canonicalGitHubRepo(project), name: projectField(project, "name"), defaultBranch: projectField(project, "defaultBranch") };
		},
	});
	// What the move would push now, or why it cannot move.
	const previewKey = ["move-preview", sourceHost, session.id];
	const preview = useQuery({
		queryKey: previewKey,
		queryFn: async () => {
			const { data, error: failure } = await clientForSessionHost(sourceHost).GET("/api/v1/sessions/{sessionId}/move/preview", {
				params: { path: { sessionId: session.id }, query: { repositories: true } },
			});
			if (failure || !data) throw apiErrorException(failure, "Could not read the session's changes");
			return data;
		},
		retry: false,
		// Reopening the dialog must not show the last preview while it reloads.
		gcTime: 0,
	});
	const signedIn = Boolean(cloudClient && org);
	// Signed in to Cloud, but its organization is not read yet (or could not
	// be): no sign-in to offer, only a wait, or a retry.
	const authenticated = userId !== "";
	const orgPending = authenticated && !org && Boolean(orgLoading);
	const connections = useProviderConnections(signedIn);
	// The repository as GitHub names it now. An origin still written with an
	// old owner or name (the repository was renamed or transferred) reaches the
	// same repository, which Cloud and its GitHub App know by the current name.
	const originKey = sourceRepo.data?.key ?? "";
	const repositories = preview.data?.repositories ?? [];
	const several = repositories.length > 1;
	const workspaceKeys = repositories.map((candidate) => candidate.repoKey);
	const repo = several ? [...workspaceKeys].sort().join(" ") : sourceRepo.data?.canonicalKey || originKey;
	const repoKeys = new Set([originKey, repo].filter(Boolean));
	const repoNames = several
		? repositories.map((candidate) => gitHubFullName(candidate.url) ?? candidate.repoKey)
		: [repo.split("/").slice(1).join("/")].filter(Boolean);
	const repoName = new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(repoNames);
	const project = several
		? matchCloudWorkspace(cloudProjects.data ?? [], workspaceKeys)
		: repo ? (cloudProjects.data ?? []).find((candidate) => repoKeys.has(repoKey(candidate.repositoryUrl))) : undefined;
	// Cloud has no project for this GitHub repository: the move connects the
	// repository to Cloud first, through the organization's GitHub App.
	const needsProject = signedIn && !sourceRepo.isPending && !cloudProjects.isPending && !project && Boolean(repo) && repo.split(" ").every((key) => key.startsWith("github.com/"));
	// Checked before anything is pushed, so the dialog can offer to connect
	// GitHub instead of failing after the push.
	const githubRepos = useCloudGitHubAppRepositories(org?.id, needsProject && !finishing, { retry: false });
	// By GitHub's repository id first, which survives a rename the App's list
	// has not caught up with, then by name.
	const canonicalId = sourceRepo.data?.canonicalId;
	const grantFor = (key: string) => githubRepos.data?.find((candidate) => repoKey(candidate.htmlUrl || `https://github.com/${candidate.fullName}`) === key);
	const missingRepos = needsProject && several ? repoNames.filter((_, index) => !grantFor(workspaceKeys[index])) : [];
	// Cloud keeps one project per main repository, so lead with one none has yet.
	const leading = several ? repositories.find((candidate) => !(cloudProjects.data ?? []).some((existing) => repoKey(existing.repositoryUrl) === candidate.repoKey)) : undefined;
	const grant = needsProject && !several
		? (canonicalId ? githubRepos.data?.find((candidate) => candidate.githubRepositoryId === canonicalId) : undefined) ??
			githubRepos.data?.find((candidate) => repoKeys.has(repoKey(candidate.htmlUrl || `https://github.com/${candidate.fullName}`)))
		: undefined;
	const githubPending = needsProject && !finishing && githubRepos.isPending && githubRepos.fetchStatus !== "idle";
	// The plan is read before anything moves: without one Cloud refuses the
	// session only after the agent stopped and the branch was pushed. A summary
	// that cannot be read refuses nothing here; Cloud still decides.
	const billingPending = offering.selfServeBilling && billing.isPending && !billing.isError;
	const loading = signedIn && (sourceRepo.isPending || cloudProjects.isPending || cloudSessions.isPending || preview.isPending || connections.isPending || billingPending);
	// The repository's default branch: the daemon resolves it from origin when
	// the project only knows it as "auto", which Cloud would take literally.
	const localDefault = sourceRepo.data?.defaultBranch === "auto" ? "" : sourceRepo.data?.defaultBranch;
	const defaultBranch = preview.data?.defaultBranch || localDefault || "";
	const displayName = sourceRepo.data?.name || repo.split("/").at(-1) || repo;
	// Only a Cloud project is made, for the repository that exists: through the
	// GitHub App when it grants the repository, else from its URL for someone
	// who still has a GitHub token saved in Cloud from before the App.
	const leadingGrant = leading ? grantFor(leading.repoKey) : undefined;
	const newProject: MoveNewProject | undefined = !loading && !githubPending && needsProject
		? several
			? leading && leadingGrant && missingRepos.length === 0
				? {
					kind: "github", repositoryKey: leading.repoKey, workspaceKeys,
					request: {
						githubRepositoryId: leadingGrant.githubRepositoryId,
						displayName: sourceRepo.data?.name || session.workspaceName,
						config: {
							layout: CLOUD_WORKSPACE_LAYOUT,
							repos: repositories.filter((candidate) => candidate !== leading).map((candidate) => ({ url: canonicalGitHubUrl(grantFor(candidate.repoKey)?.fullName ?? gitHubFullName(candidate.url) ?? "") })),
						},
					},
				}
				: undefined
			: grant
			? { kind: "github", repositoryKey: repo, repositoryKeys: [...repoKeys], request: { githubRepositoryId: grant.githubRepositoryId, displayName } }
			: hasSavedGitHubToken(connections.data)
				? { kind: "token", repositoryKey: repo, repositoryKeys: [...repoKeys], request: { displayName, repositoryUrl: `https://${repo}`, defaultBranch } }
				: undefined
		: undefined;
	/** What the person must do before this move can run: sign in, or let Cloud's GitHub App reach the repository. */
	const access: MoveAccess | undefined = !signedIn
		? (authenticated ? undefined : "sign_in")
		: needsProject && !finishing && !loading && !githubPending && !newProject && (!several || missingRepos.length > 0) ? "github" : undefined;
	const accessRepos = several ? missingRepos : repoNames;
	const workspaceProblem = several && !project ? workspaceRepositoriesProblem(repositories.map((candidate) => candidate.url)) : undefined;
	const severalUnavailable = !several || finishing
		? undefined
		: !offering.features.includes(CLOUD_REPOSITORIES_FEATURE)
			? t("move.repositoriesNeedCloudUpdate")
			: workspaceProblem
				? workspaceProblem.kind === "limit" ? t("cloudWorkspace.problemLimit", { count: MAX_WORKSPACE_REPOSITORIES }) : additionalReposProblemMessage(t, workspaceProblem)
				: project
					? undefined
					: org?.role !== undefined && !canManageBilling(org)
						? t("move.repositoriesNeedAdmin", { repos: repoName })
						: needsProject && !leading ? t("move.repositoriesTaken") : undefined;
	const harness = cloudHarness(session.provider);
	const branch = preview.data?.branch ?? "";
	// Cloud refuses a second live session on a branch, but only after the push.
	// Checked before the first attempt only: after it, the holder can be this move's own session.
	const branchHolder =
		project && !finishing
			? (cloudSessions.data ?? []).find((s) => s.projectId === project.id && s.branch === branch && !s.isTerminated)
			: undefined;
	// Refused here so nothing is pushed: Cloud would start the session on the
	// project's default branch, and the push would land the work on it.
	const cloudDefault = project?.defaultBranch ?? (newProject?.kind === "github" ? grant?.defaultBranch : undefined);
	const onCloudDefault = Boolean(cloudDefault && branch && cloudDefault === branch);
	// An earlier move being finished is not refused: Cloud may already hold its session.
	const needsPlan = signedIn && !loading && !finishing && moveNeedsPlan(offering.selfServeBilling, billing.data);
	const orchestrator = isOrchestratorSession(session);
	const movesOrchestrators = offering.features.includes(CLOUD_ORCHESTRATOR_MOVE_FEATURE);
	const orchestratorInCloud = orchestrator && !finishing && Boolean(project && (cloudSessions.data ?? []).some((s) => s.projectId === project.id && s.kind === "orchestrator" && !s.isTerminated));
	const statePlaces = (projectId: string): Parameters<typeof carryOrchestratorState> => [localOrchestratorState(clientForSessionHost(sourceHost), session.workspaceId), cloudOrchestratorState(cloudClient!, org?.id ?? "", projectId)];
	const orchestratorCheck = useOrchestratorMoveCheck(
		orchestrator && movesOrchestrators && signedIn && Boolean(project) && !finishing && !orchestratorInCloud,
		[org?.id, project?.id, session.workspaceId],
		() => statePlaces(project?.id ?? ""),
	);
	const previewError = preview.error ? sourceErrorText(apiErrorCode(preview.error.cause), preview.error.message, apiErrorDetails(preview.error.cause)) : undefined;
	const unavailable = orgPending
		? undefined
		: !signedIn
		? authenticated ? t("move.orgUnavailable") : t("move.signedOut")
		: loading || githubPending || orchestratorCheck.loading
			? undefined
			: cancelPending && step === undefined
				? t("move.cancelPending", { title: session.title })
			: needsPlan
				? t("move.planNeeded")
			: severalUnavailable
				? severalUnavailable
			: access === "github"
				? t("move.githubNeeded", { repo: new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(accessRepos) })
			: !project && !newProject && !(finishing && createdProject.current)
				? // Without an origin there is no repository to look up; the daemon says why.
					(!repo && previewError) || t("move.noCloudProject")
				: !offering.features.includes(CLOUD_BRANCH_FEATURE) || (orchestrator && !movesOrchestrators)
					? t("move.cloudNeedsUpdate")
				: orchestratorInCloud
					? t("moveProject.orchestratorThere", { host: t("remote.aoCloud") })
				: orchestratorCheck.refusal
					? orchestratorCheck.refusal
					: finishing
						? undefined
						: !(CLOUD_AGENT_PROVIDERS as readonly string[]).includes(harness) || !cloudAgentOffered(harness, offering.chatHarnesses)
							? t("move.cloudAgentUnsupported", { agent: agentLabel(harness) })
							: !isCloudHarnessConnected(connections.data, harness)
								? t("move.cloudAgentNotConnected", { agent: agentLabel(harness) })
								: previewError
									? previewError
									: onCloudDefault
										? t("move.onDefaultBranch", { branch })
										: newProject?.kind === "token" && !defaultBranch
											? t("move.noDefaultBranch")
											: branchHolder
												? t("move.branchInUse", { branch, session: branchHolder.displayName })
												: undefined;
	// An empty projectId has the move create newProject.
	const target: MoveTarget | undefined =
		org && seeded && (project || newProject || finishing) && !loading && !githubPending && !orchestratorCheck.loading && !unavailable
			? { orgId: org.id, projectId: createdProject.current ?? project?.id ?? "", harness, chat: offering.chatHarnesses.includes(harness) }
			: undefined;
	const changes = (preview.data?.changes ?? []).map((change) => (change.repository ? { ...change, path: `${change.repository}/${change.path}` } : change));
	const renamedFolders = repositories.flatMap((candidate) => {
		const cloudFolder = repoDirName(candidate.url);
		return cloudFolder === candidate.directory ? [] : [{ from: candidate.directory, to: cloudFolder }];
	});
	// Secret environment files the move leaves on this computer.
	const withheld = preview.data?.withheld ?? [];
	const transcript = preview.data?.transcript;
	// Artifact files live outside the worktree. They are copied when Cloud takes
	// them, read from this computer's disk, and otherwise stay behind.
	const artifacts = preview.data?.artifacts;
	const copiesArtifacts = sourceHost === LOCAL_HOST && offering.features.includes(CLOUD_ARTIFACTS_FEATURE);
	// Cloud resumes the agent's conversation; without it the session starts from the handoff note.
	const carriesTranscript =
		offering.features.includes(CLOUD_TRANSCRIPT_FEATURE) && Boolean(transcript && !transcript.unavailable && transcript.bytes > 0);

	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(sourceHost) });
		void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
		void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
	};

	/**
	 * projectId moves into a Cloud project created after this session was
	 * checked (another session of the same repository, moved just before it in
	 * one batch), so the project is not created twice.
	 */
	const start = async (options: { projectId?: string } = {}): Promise<MoveResult | undefined> => {
		if (!target || !cloudClient) return undefined;
		if (!target.projectId && options.projectId) createdProject.current = options.projectId;
		const projectId = target.projectId || createdProject.current || "";
		if (step === undefined) {
			const copying = copiesArtifacts && artifacts?.files !== 0 && !saved;
			setSteps([...(projectId ? [] : ["project" as const]), ...MOVE_STEPS.flatMap((item) => (item === "import" && copying ? ["artifacts" as const, item] : [item]))]);
		}
		facts.turn ||= midTurn(session);
		withdrawCancelReport({ kind: "cancel", host: session.hostId, sessionId: session.id });
		setArtifactsProgress(undefined);
		setError(undefined);
		setResult(undefined);
		try {
			const moved = await cancelling.run((signal) => moveSession(
				{
					sessionId: session.id,
					moveId,
					target: { ...target, projectId },
					...(artifacts ? { artifacts } : {}),
					...(several ? { repositories: true } : {}),
					...(projectId || !newProject ? {} : { createProject: newProject }),
					...(hostLabel ? { sourceLabel: hostLabel } : {}),
				},
				{
					source: clientForSessionHost(sourceHost),
					cloud: cloudClient,
					signal,
					onStep: (next) => {
						facts.step = next;
						setSteps((current) => stepsReaching(current, next));
						setStep(next);
					},
					onProjectCreated: (id) => {
						createdProject.current = id;
						facts.project = newProject?.request.displayName;
					},
					cloudRequest,
					...(orchestrator ? { carryOrchestrator: (projectId: string) => carryOrchestratorState(...statePlaces(projectId)) } : {}),
					sourceErrorText,
					...(hostLabel ? { noAnswerText: t("move.hostNoAnswer", { host: hostLabel }) } : {}),
					onCreate: ({ request, key, pushed, artifacts, agentWasRunning }) => {
						useUnsettledMoveStore.getState().set(attemptKey, {
							moveId, orgId: target.orgId, request, key, pushed, artifacts, agentWasRunning, projectId: createdProject.current, accountId: userId,
						});
					},
					...(copiesArtifacts
						? { uploadArtifacts: artifactUploader({ daemon: clientForSessionHost(sourceHost), sessionId: session.id, baseUrl: cloudBaseUrl, orgId: target.orgId, account: userId, onProgress: setArtifactsProgress, signal }) }
						: {}),
					...(carriesTranscript
						? {
							uploadTranscript: (importId: string, harness: string, agentSessionId: string, gzip: Uint8Array) => uploadCloudTranscript(cloudBaseUrl, target.orgId, importId, harness, agentSessionId, gzip),
							uploadTranscriptSidecar: (importId: string, gzip: Uint8Array) => uploadCloudTranscriptSidecar(cloudBaseUrl, target.orgId, importId, gzip),
						}
						: {}),
				},
			).catch((failure: unknown) => {
				// Kept only while Cloud may hold a session of this move; otherwise a
				// later move starts afresh, from the session as it is then.
				useUnsettledMoveStore.getState().set(
					attemptKey,
					cloudRequest.createUnsettled && cloudRequest.current
						? { moveId, orgId: target.orgId, request: cloudRequest.current, key: cloudRequest.key, pushed: cloudRequest.pushed, artifacts: cloudRequest.artifacts, agentWasRunning: cloudRequest.agentWasRunning, projectId: createdProject.current, accountId: userId }
						: undefined,
				);
				throw failure;
			}), (result) => !result.completeError);
			if (!moved) return undefined;
			useUnsettledMoveStore.getState().set(attemptKey, undefined);
			if (moved.completeError) {
				// The session runs in Cloud; recording that here is retried until it lands.
				useUnfinishedMoveStore.getState().add({
					kind: "complete", host: session.hostId, sessionId: session.id, moveId, orgId: target.orgId, cloudSessionId: moved.sessionId, accountId: userId,
				});
			}
			setResult(moved);
			return moved;
		} catch (failure) {
			setError(failure instanceof Error ? failure : new AoError("SESSION_MOVE_FAILED", String(failure)));
			return undefined;
		} finally {
			refresh();
		}
	};

	/** Cancels the move, and leaves the session ready to move again. Undefined when it is too late and the move goes on. */
	const cancel = async (): Promise<EndedMove | undefined> => {
		const ended = await cancelling.cancel((failure) => {
			const pushed = (failure instanceof MoveError ? failure.pushed : undefined) ?? cloudRequest.pushed;
			return {
				kind: "cancel", host: session.hostId, hostLabel, sessionId: session.id, moveId, orgId: org?.id ?? "", accountId: userId, title: session.title, branch, pushed,
				mayBePushed: !pushed && facts.step === "export",
				agentWasRunning: cloudRequest.agentWasRunning ?? session.activity?.state !== "exited",
				agentWorked: facts.turn && cloudRequest.agentWasRunning === true,
				cloudSessionId: cloudRequest.cloudSessionId,
				createKey: cloudRequest.key,
				createdProject: facts.project,
			};
		});
		if (!ended) return undefined;
		await undoCarried(cloudRequest);
		setStep(undefined);
		setError(undefined);
		setResult(undefined);
		void queryClient.resetQueries({ queryKey: previewKey });
		refresh();
		return ended;
	};

	return {
		sourceHost, hostLabel, step, steps, result, error, moving, saved, loading: loading || githubPending || orgPending || orchestratorCheck.loading, unavailable,
		/** Reads what the move would push again, when that is why it cannot run. */
		checkAgain: previewError !== undefined && unavailable === previewError ? () => void queryClient.resetQueries({ queryKey: previewKey }) : undefined,
		access: severalUnavailable ? undefined : access, accessRepos, needsPlan, repo, repoName, repoNames, renamedFolders, project, newProject, branch,
		target, changes, withheld, transcript, artifacts, copiesArtifacts, artifactsProgress, progress, carriesTranscript, start, cancel,
		/** The Orchestrator the session runs on can cancel its move, and Cloud offers it. */
		canCancel: preview.data?.cancellable === true && offering.features.includes(CLOUD_MOVE_CANCEL_FEATURE),
		cancelling: cancelling.state === "cancelling",
		/** The session runs in Cloud, or is about to be recorded as such. */
		cancelTooLate: cancelling.state === "too-late" || (moving && step === "complete"),
		/** The Cloud project this move created, once it has. */
		createdProjectId: () => createdProject.current,
	};
}

/**
 * GitHub's current key and repository id for a project whose github.com
 * origin was renamed or transferred, as the daemon resolves it
 * (canonicalRepo, canonicalRepoId); empty while it has not.
 */
export function canonicalGitHubRepo(project: object | undefined): { canonicalKey: string; canonicalId?: string } {
	const fields = (project ?? {}) as Record<string, unknown>;
	const fullName = typeof fields.canonicalRepo === "string" ? fields.canonicalRepo : "";
	const key = fullName && repoKey(projectRepo(project)).startsWith("github.com/") ? repoKey(`https://github.com/${fullName}`) : "";
	const id = typeof fields.canonicalRepoId === "number" && fields.canonicalRepoId > 0 ? String(fields.canonicalRepoId) : undefined;
	return { canonicalKey: key, ...(key && id ? { canonicalId: id } : {}) };
}

/** A project's origin URL; a project the daemon could not resolve has none. */
export function projectRepo(project: object | undefined): string {
	return projectField(project, "repo");
}

export function projectField(project: object | undefined, field: "repo" | "name" | "defaultBranch"): string {
	const value = project && field in project ? (project as Record<string, unknown>)[field] : undefined;
	return typeof value === "string" ? value : "";
}

export type SessionMove = ReturnType<typeof useSessionMove>;

/** A move's missing prerequisite: a Cloud sign-in, or GitHub access to the repository. */
export type MoveAccess = "sign_in" | "github";

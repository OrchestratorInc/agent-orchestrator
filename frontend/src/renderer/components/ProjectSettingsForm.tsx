import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { apiErrorException } from "../lib/api-error-exception";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useEffect, useState } from "react";
import { ProjectSettingsSection as SettingsSection } from "@aoagents/product-ui";
import type { components } from "../../api/schema";
import { useAgentReadinessQuery, useEnsureAgentReadiness } from "../hooks/useAgentReadinessQuery";
import { useRemoteProjectQuery, workspaceQueryKeyForHost, workspaceQueryOptions } from "../hooks/useWorkspaceQuery";
import { useOtherIntakeHosts } from "../hooks/useOtherIntakeHosts";
import { useSettings } from "../hooks/useSettings";
import { useConnectedHosts } from "../hooks/useHostConnection";
import { apiClient, apiErrorCode } from "../lib/api-client";
import { clientForHost } from "../lib/host-clients";
import { LOCAL_HOST, refKey } from "../lib/hosts";
import { isLaunchableAgent } from "../lib/agent-select-options";
import { WORKER_DEFAULT_REVIEWERS } from "../lib/reviewer-harnesses";
import { PROJECT_SETTINGS_REFRESH_MS } from "../lib/project-settings-refresh";
import { captureRendererEvent } from "../lib/telemetry";
import { importableProject } from "../lib/session-import";
import { useSessionImportStore } from "../stores/session-import-store";
import { useUiStore } from "../stores/ui-store";
import { newestActiveOrchestrator } from "../types/workspace";
import { conversationQueryKey, invalidateConversationProviderCatalogs } from "../hooks/useConversation";
import { applyOrchestratorSelection, OrchestratorBusyError, OrchestratorSwitchError } from "../lib/apply-orchestrator-selection";
import { agentLabel } from "../lib/agent-options";
import { ConfirmDialog } from "./ConfirmDialog";
import { RequiredAgentField } from "./CreateProjectAgentSheet";
import { buildIntake } from "./IntakeFields";
import { ReviewerSelect, reviewerTrustWarning } from "./ReviewerSelect";
import { ProjectSettingsEditor, type ProjectAgentPickerProps, type ProjectSettingsDraft } from "./ProjectSettingsEditor";
import { CloudProjectSettingsAdapter } from "./CloudProjectSettingsForm";
import { OrchestratorObjectiveSettings } from "./projectbots/OrchestratorObjectiveSettings";
import { OrchestratorLookSettings } from "./projectbots/OrchestratorLookSettings";
import { LocalOrchestratorInstructions } from "./ProjectInstructionsSettings";
import { OrchestratorReposSettings } from "./projectbots/OrchestratorReposSettings";
import { SettingsRow } from "./settings/SettingsRow";
import { Button } from "./ui/button";

type Project = components["schemas"]["Project"];
type ProjectConfig = components["schemas"]["ProjectConfig"];
type TrackerIntakeConfig = components["schemas"]["TrackerIntakeConfig"];

const DEFAULT_BRANCH_AUTO = "auto";

const projectQueryKey = (id: string, hostId?: string) => hostId ? ["project", hostId, id] as const : ["project", id] as const;

/** "sandbox" exists only for Cloud projects; "pullRequests" only in Orchestrator V2 settings. */
export type ProjectSettingsSection = "general" | "agents" | "sandbox" | "pullRequests";
export type ProjectSettingsSaveState = {
	phase: "idle" | "pending" | "saving" | "saved" | "failed";
	dirty?: boolean;
	requestPending?: boolean;
	error?: string;
	replacementError?: string;
	/** The draft is dirty but cannot be saved as it stands (e.g. an invalid name). */
	unsaveable?: boolean;
	retry?: () => void;
	/** Saving the draft needs the user first: text to shorten, or a question to answer. */
	blocked?: boolean;
	/** The field being saved shows this state itself. */
	shownInline?: boolean;
};

type ProjectSettingsFormProps = {
	projectId: string;
	/** Installation ID of the self-hosted daemon that owns this project. */
	hostId?: string;
	cloudOrgId?: string;
	section?: ProjectSettingsSection;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
	/** Orchestrator V2 shows the project as its orchestrator, so the form names it so. */
	asOrchestrator?: boolean;
};

export function ProjectSettingsForm(props: ProjectSettingsFormProps) {
	return props.cloudOrgId !== undefined
		? <CloudProjectSettingsAdapter {...props} cloudOrgId={props.cloudOrgId} />
		: <LocalProjectSettingsAdapter {...props} />;
}

function LocalProjectSettingsAdapter({
	projectId,
	hostId,
	section = "general",
	onSaveState,
	asOrchestrator = false,
}: ProjectSettingsFormProps) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const connected = useConnectedHosts();
	const hostConnected = !hostId || connected.includes(hostId);
	useEffect(() => {
		if (!hostConnected) onSaveState?.({ phase: "idle" });
	}, [hostConnected, onSaveState]);

	const query = useQuery({
		queryKey: projectQueryKey(projectId, hostId),
		enabled: hostConnected,
		refetchInterval: PROJECT_SETTINGS_REFRESH_MS,
		queryFn: async () => {
			const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).GET("/api/v1/projects/{id}", {
				params: { path: { id: projectId } },
			});
			if (error) throw apiErrorException(error);
			if (data?.status !== "ok") throw new Error(t(asOrchestrator ? "settings.orchestrator.degraded" : "settings.project.degraded"));
			return data.project as Project;
		},
	});

	return (
		<>
			{!hostConnected ? <p role="alert" className="text-pretty text-sm text-error">{t("remote.hostOffline")}</p> : null}
			{!query.data && hostConnected && query.isLoading ? (
				<p className="text-sm text-settings-muted">{t(asOrchestrator ? "settings.orchestrator.loading" : "settings.project.loading")}</p>
			) : !query.data && hostConnected ? (
				<p className="text-sm text-error">{query.error instanceof Error ? query.error.message : t(asOrchestrator ? "settings.orchestrator.loadFailed" : "settings.project.loadFailed")}</p>
			) : query.data ? (
				<div hidden={!hostConnected}>
				<SettingsBody
					key={refKey({ host: hostId ?? LOCAL_HOST, id: projectId })}
					project={query.data}
					readAt={query.dataUpdatedAt}
					onSaved={() =>
						queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) }).catch(() => {
							// Saving succeeds even if the cache refresh fails.
						})
					}
					projectId={projectId}
					hostId={hostId}
					hostConnected={hostConnected}
					section={section}
					onSaveState={onSaveState}
					asOrchestrator={asOrchestrator}
				/>
				</div>
			) : null}
		</>
	);
}

function saveFailureCode(error: unknown): string | undefined {
	for (let depth = 0; depth < 4 && error != null; depth++) {
		const code = apiErrorCode(error);
		if (code) return code;
		error = error instanceof Error ? error.cause : undefined;
	}
	return undefined;
}

function SettingsBody({ project, readAt, projectId, hostId, hostConnected, onSaved, section = "general", onSaveState, asOrchestrator }: {
	project: Project;
	readAt: number;
	projectId: string;
	hostId?: string;
	hostConnected: boolean;
	onSaved: () => Promise<void>;
	section?: ProjectSettingsSection;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
	asOrchestrator: boolean;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const workspaceQuery = useQuery({ ...workspaceQueryOptions, enabled: !hostId });
	const remoteProjectQuery = useRemoteProjectQuery(hostId ?? "", projectId);
	const config = project.config ?? {};
	const isScratchProject = project.kind === "scratch";
	const { settings } = useSettings(hostId);
	const intakeVisible = !isScratchProject && !!settings?.trackerIntakeEnabled;
	const workspace = hostId ? remoteProjectQuery.data : workspaceQuery.data?.find((item) => item.id === projectId);
	const developerMode = useUiStore((state) => state.developerMode);
	const otherIntake = useOtherIntakeHosts(developerMode && intakeVisible ? workspace : undefined, { hostId, projectId });
	const openProjectImport = useSessionImportStore((state) => state.openProjectImport);
	const intake: TrackerIntakeConfig = config.trackerIntake ?? {};
	const initialValues: ProjectSettingsDraft = {
		// Orchestrator V2 shows the orchestrator's own name, so that is the name edited here.
		displayName: asOrchestrator ? project.identity?.name ?? project.name : project.name,
		defaultBranch: config.defaultBranch ?? DEFAULT_BRANCH_AUTO,
		sessionPrefix: config.sessionPrefix ?? "",
		workerAgent: config.worker?.agent ?? "",
		orchestratorAgent: config.orchestrator?.agent ?? "",
		workerModel: config.worker?.agentConfig?.model ?? config.agentConfig?.model ?? "",
		workerEffort: config.worker?.agentConfig?.effort ?? config.agentConfig?.effort ?? "",
		workerPermissions: config.worker?.agentConfig?.permissions ?? config.agentConfig?.permissions ?? "",
		orchestratorModel: config.orchestrator?.agentConfig?.model ?? config.agentConfig?.model ?? "",
		orchestratorEffort: config.orchestrator?.agentConfig?.effort ?? config.agentConfig?.effort ?? "",
		orchestratorPermissions: config.orchestrator?.agentConfig?.permissions ?? config.agentConfig?.permissions ?? "",
		workerMode: config.worker?.agentConfig?.mode ?? config.agentConfig?.mode ?? "",
		orchestratorMode: config.orchestrator?.agentConfig?.mode ?? config.agentConfig?.mode ?? "",
		reviewerHarness: config.reviewers?.[0]?.harness ?? "",
		reviewerModel: config.reviewers?.[0]?.agentConfig?.model ?? config.agentConfig?.model ?? "",
		reviewerMode: config.reviewers?.[0]?.agentConfig?.mode ?? config.agentConfig?.mode ?? "",
		reviewerEffort: config.reviewers?.[0]?.agentConfig?.effort ?? config.agentConfig?.effort ?? "",
		reviewerPermissions: config.reviewers?.[0]?.agentConfig?.permissions ?? config.agentConfig?.permissions ?? "",
		autoReview: config.autoReview ?? false,
		workersRequestReview: config.workersRequestReview ?? false,
		browserTemporary: config.browserTemporary ?? false,
		attributionCommitTrailer: !config.attribution?.disableCommitTrailer,
		attributionPRFooter: !config.attribution?.disablePRFooter,
		intakeEnabled: intake.enabled ?? false,
		intakeRepo: intake.repo ?? "",
		intakeAssignee: intake.assignee ?? "",
		intakeLabel: intake.label ?? "",
		...(asOrchestrator ? { digestEnabled: config.digest?.enabled ?? false, reviewQuestion: !config.reviewQuestionOff } : {}),
	};
	const activeOrchestrator = newestActiveOrchestrator(workspace?.sessions ?? []);
	const agentsQuery = useAgentReadinessQuery(true, hostId);
	useEnsureAgentReadiness({ hostId });
	const [stopPrompt, setStopPrompt] = useState<{ agent: string; answer: (stop: boolean) => void }>();
	const askToStopOrchestrator = (agent: string) => new Promise<boolean>((resolve) => {
		setStopPrompt({ agent, answer: (stop) => { setStopPrompt(undefined); resolve(stop); } });
	});
	const persist = async (values: ProjectSettingsDraft, baseline: ProjectSettingsDraft): Promise<{ values: ProjectSettingsDraft }> => {
		const displayName = values.displayName.trim();
		const { model: _legacyModel, mode: _legacyMode, effort: _legacyEffort, permissions: _legacyPermissions, ...sharedAgentConfig } = config.agentConfig ?? {};
		const existingReviewer = config.reviewers?.[0];
		const existingReviewerAgentConfig = existingReviewer?.harness === values.reviewerHarness ? existingReviewer.agentConfig : undefined;
		const next: ProjectConfig = isScratchProject
			? {
					...scratchSupportedConfig(config),
					worker: {
						...config.worker,
						agent: values.workerAgent,
						agentConfig: buildRoleAgentConfig(config.worker?.agentConfig, values.workerModel, values.workerMode, values.workerEffort, values.workerPermissions),
					},
					orchestrator: {
						...config.orchestrator,
						agent: values.orchestratorAgent,
						agentConfig: buildRoleAgentConfig(
							config.orchestrator?.agentConfig,
							values.orchestratorModel,
							values.orchestratorMode,
							values.orchestratorEffort,
							values.orchestratorPermissions,
						),
					},
					agentConfig: blankToUndefined({
						...sharedAgentConfig,
						permissions: undefined,
					}),
				}
			: {
					...config,
					defaultBranch: values.defaultBranch.trim() === DEFAULT_BRANCH_AUTO ? undefined : values.defaultBranch || undefined,
					sessionPrefix: values.sessionPrefix || undefined,
					worker: {
						...config.worker,
						agent: values.workerAgent,
						agentConfig: buildRoleAgentConfig(config.worker?.agentConfig, values.workerModel, values.workerMode, values.workerEffort, values.workerPermissions),
					},
					orchestrator: {
						...config.orchestrator,
						agent: values.orchestratorAgent,
						agentConfig: buildRoleAgentConfig(
							config.orchestrator?.agentConfig,
							values.orchestratorModel,
							values.orchestratorMode,
							values.orchestratorEffort,
							values.orchestratorPermissions,
						),
					},
					agentConfig: blankToUndefined({
						...sharedAgentConfig,
						permissions: undefined,
					}),
					reviewers: values.reviewerHarness
						? [
								{
									harness: values.reviewerHarness,
									agentConfig: buildRoleAgentConfig(
										existingReviewerAgentConfig,
										values.reviewerModel,
										values.reviewerMode,
										values.reviewerEffort,
										values.reviewerPermissions,
									),
								},
							]
						: undefined,
					trackerIntake: buildIntake(
						{
							enabled: values.intakeEnabled,
							repo: values.intakeRepo,
							assignee: values.intakeAssignee,
							label: values.intakeLabel,
						},
						config.trackerIntake,
					),
					autoReview: values.autoReview,
					workersRequestReview: values.workersRequestReview || undefined,
					// Opt-outs: an unset field means on, so only a switched-off part is stored.
					attribution: blankToUndefined({
						disableCommitTrailer: values.attributionCommitTrailer === false || undefined,
						disablePRFooter: values.attributionPRFooter === false || undefined,
					}),
				};
		// The instructions save on their own, and this write replaces the whole config.
		const latestConfig = queryClient.getQueryData<Project>(projectQueryKey(projectId, hostId))?.config ?? config;
		next.agentRules = latestConfig.agentRules;
		next.orchestratorRules = latestConfig.orchestratorRules;
		next.browserTemporary = values.browserTemporary || undefined;
		if (asOrchestrator) next.reviewQuestionOff = values.reviewQuestion === false || undefined;
		if (asOrchestrator) next.digest = blankToUndefined({ ...config.digest, enabled: values.digestEnabled || undefined });
		const selectionChanged = values.orchestratorAgent !== baseline.orchestratorAgent || values.orchestratorModel !== baseline.orchestratorModel;
		if (selectionChanged && (hostId ? remoteProjectQuery.isPending || remoteProjectQuery.error : workspaceQuery.isPending || workspaceQuery.error)) {
			throw new OrchestratorSwitchError(new AoError("ORCHESTRATOR_STATE_UNAVAILABLE", t(asOrchestrator ? "settings.orchestrator.stateUnavailable" : "settings.project.orchestratorStateUnavailable")));
		}
		// Terminal sessions keep running; their new defaults apply on a future start.
		if (activeOrchestrator?.mode === "chat" && selectionChanged) {
			const selection = { agent: values.orchestratorAgent, model: values.orchestratorModel };
			let model: string;
			try {
				model = await applyOrchestratorSelection(activeOrchestrator, selection, hostId).catch(switchFailed);
			} catch (error) {
				if (!(error instanceof OrchestratorBusyError)) throw error;
				if (!await askToStopOrchestrator(values.orchestratorAgent)) {
					return persist({ ...values, ...orchestratorChoice(baseline) }, baseline);
				}
				model = await applyOrchestratorSelection(activeOrchestrator, selection, hostId, true).catch(switchFailed);
			}
			next.orchestrator = { ...next.orchestrator, agentConfig: { ...next.orchestrator?.agentConfig, model } };
		}
		const client = hostId ? clientForHost(hostId) : apiClient;
		// First, so a name another orchestrator has stops the save before anything else changes.
		if (asOrchestrator && displayName !== baseline.displayName.trim()) {
			const renamed = await client.PATCH("/api/v1/projects/{id}/identity", { params: { path: { id: projectId } }, body: { name: displayName } });
			if (renamed.error) throw apiErrorException(renamed.error);
		}
		const { data, error } = await client.PUT("/api/v1/projects/{id}", {
			params: { path: { id: projectId } },
			body: { displayName: asOrchestrator ? project.name : displayName, config: next },
		});
		if (error) throw apiErrorException(error);
		const stored = data?.project?.config?.orchestrator;
		return { values: { ...values, orchestratorAgent: stored?.agent ?? values.orchestratorAgent, orchestratorModel: stored?.agentConfig?.model ?? next.orchestrator?.agentConfig?.model ?? "" } };
	};
	const save = async (values: ProjectSettingsDraft, baseline: ProjectSettingsDraft) => {
		try {
			const result = await persist(values, baseline);
			void captureRendererEvent("ao.settings.saved", { project_id: projectId });
			return result;
		} catch (error) {
			void captureRendererEvent("ao.renderer.settings_save_failed", { project_id: projectId, error_code: saveFailureCode(error) });
			throw error;
		} finally {
			void queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, hostId) });
			void queryClient.invalidateQueries({ queryKey: hostId ? ["project-config", hostId, projectId] : ["project-config", projectId] });
			void onSaved();
			if (activeOrchestrator) {
				void queryClient.invalidateQueries({ queryKey: conversationQueryKey(activeOrchestrator.id, hostId) });
				invalidateConversationProviderCatalogs(queryClient, activeOrchestrator.id, hostId);
			}
		}
	};
	return <>
		<ConfirmDialog
			open={stopPrompt !== undefined}
			title={t("settings.project.orchestratorBusyTitle")}
			description={t("settings.project.orchestratorBusyDescription", { agent: agentLabel(stopPrompt?.agent ?? "") })}
			confirmLabel={t("settings.project.orchestratorBusyStop")}
			cancelLabel={t("settings.project.orchestratorBusyKeep")}
			initialFocus="cancel"
			onConfirm={() => stopPrompt?.answer(true)}
			onOpenChange={(open) => { if (!open) stopPrompt?.answer(false); }}
		/>
		<ProjectSettingsEditor defaultPermissions={(agent) => settings?.harnessDefaults?.[agent]?.permissions} initialValues={initialValues} readAt={readAt} section={section} disabled={!hostConnected}
		capabilities={{ workflow: !isScratchProject, sessionPrefix: !isScratchProject, sessionPrefixPlaceholder: "orchestrator", intake: intakeVisible, reviewer: !isScratchProject, requiredAgents: true, workersRequestReview: !isScratchProject, browserTemporary: !hostId, orchestrator: asOrchestrator, attribution: !isScratchProject && !hostId && !!settings?.commitAttribution }}
		details={[{ label: t(asOrchestrator ? "settings.orchestrator.path" : "settings.project.path"), value: project.path, href: hostId ? undefined : `file://${encodeURI(project.path)}` }, { label: t("settings.project.repo"), value: project.repo || "—", href: project.repo ? repositoryHref(project.repo) : undefined }]}
		workspaceRepos={project.kind === "workspace" ? project.workspaceRepos ?? [] : undefined} repository={project.repo}
		modelScope={() => ""} defaultReviewer={(draft) => WORKER_DEFAULT_REVIEWERS[draft.workerAgent] ?? "claude-code"}
		reviewerWarning={reviewerTrustWarning} intakeWarning={otherIntake.length ? t("settings.project.intakeElsewhere", { computers: otherIntake.join(", ") }) : undefined} save={save} saveUnchanged onSaveState={onSaveState}
		modelHostId={hostId}
		look={asOrchestrator ? (nameField) => <OrchestratorLookSettings nameField={nameField} projectId={projectId} target={hostId ? { hostId } : {}} look={project.identity?.color} /> : undefined}
		objective={asOrchestrator ? <OrchestratorObjectiveSettings projectId={projectId} target={hostId ? { hostId } : {}} identity={project.identity} onSaved={(updated) => {
			if (updated) queryClient.setQueryData(projectQueryKey(projectId, hostId), updated as Project);
			void queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, hostId) });
		}} /> : undefined}
		instructions={asOrchestrator ? <LocalOrchestratorInstructions field="orchestratorRules" project={project} hostId={hostId} /> : undefined}
		workerInstructions={asOrchestrator ? <LocalOrchestratorInstructions field="agentRules" project={project} hostId={hostId} /> : undefined}
		repositories={asOrchestrator && workspace ? <OrchestratorReposSettings workspace={workspace} name={project.identity?.name ?? project.name} color={project.identity?.color} target={hostId ? { hostId } : {}} /> : undefined}
		generalExtra={workspace && importableProject(workspace) ? <SettingsSection title={t("sessionImport.settingsTitle")} grouped>
			<SettingsRow label={t("sessionImport.settingsLabel")} description={t("sessionImport.settingsDescription")}>
				<Button type="button" variant="quiet" size="sm" onClick={() => openProjectImport(projectId)}>{t("sessionImport.menuItem")}</Button>
			</SettingsRow>
		</SettingsSection> : undefined}
		renderAgent={(props) => <LocalAgentPicker {...props} projectId={projectId} hostId={hostId} agentsQuery={agentsQuery} />} />
	</>;
}

function LocalAgentPicker({ role, draft, value, invalid, onChange, projectId, hostId, agentsQuery }: ProjectAgentPickerProps & { projectId: string; hostId?: string; agentsQuery: ReturnType<typeof useAgentReadinessQuery> }) {
	const { t } = useTranslation();
	useEnsureAgentReadiness({ agentIds: [draft.workerAgent, draft.orchestratorAgent, draft.reviewerHarness], enabled: role === "worker" && Boolean(draft.workerAgent || draft.orchestratorAgent || draft.reviewerHarness), hostId, purpose: hostId ? "launch" : "display" });
	const disabled = agentsQuery.isFetching && agentsQuery.data === undefined;
	const agents = hostId ? agentsQuery.data?.agents.filter(isLaunchableAgent) : agentsQuery.data?.agents;
	return role === "reviewer"
		? <ReviewerSelect value={value} model={draft.reviewerModel} mode={draft.reviewerMode} projectId={projectId} hostId={hostId} harnessOnly defaultHarness={WORKER_DEFAULT_REVIEWERS[draft.workerAgent] ?? "claude-code"} triggerClassName="w-full" onChange={onChange} ariaLabel={t("settings.project.defaultReviewer")} agents={agents} disabled={disabled} />
		: <RequiredAgentField id={`${role}Agent`} variant="settings-control" value={value} placeholder={t(role === "worker" ? "settings.project.selectWorker" : "settings.project.selectOrchestrator")} label={t(role === "worker" ? "settings.project.defaultWorker" : "settings.project.defaultOrchestrator")} agents={agents} hostId={hostId} disabled={disabled} invalid={invalid} onChange={onChange} />;
}

function repositoryHref(repository: string): string | undefined {
	if (/^https?:\/\//i.test(repository)) return repository;
	if (repository.startsWith("git@")) {
		const [host, path] = repository.slice(4).split(":", 2);
		return `https://${host}/${path.replace(/\.git$/, "")}`;
	}
	if (repository.startsWith("ssh://")) {
		try {
			const parsed = new URL(repository);
			return `https://${parsed.hostname}${parsed.pathname.replace(/\.git$/, "")}`;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function scratchSupportedConfig(config: ProjectConfig): ProjectConfig {
	const {
		defaultBranch: _defaultBranch,
		reviewers: _reviewers,
		autoReview: _legacyAutoReview,
		workersRequestReview: _workersRequestReview,
		trackerIntake: _trackerIntake,
		...supported
	} = config as ProjectConfig;
	return supported;
}

function blankToUndefined<T extends object>(obj: T): T | undefined {
	return Object.values(obj).some((v) => v !== undefined) ? obj : undefined;
}

function buildRoleAgentConfig(
	existing: components["schemas"]["AgentConfig"] | undefined,
	model: string,
	mode: string,
	effort: string,
	permissions: string,
): components["schemas"]["AgentConfig"] | undefined {
	const next = { ...existing };
	if (model) next.model = model;
	else delete next.model;
	if (mode) next.mode = mode;
	else delete next.mode;
	if (effort) next.effort = effort;
	else delete next.effort;
	if (permissions) next.permissions = permissions as components["schemas"]["AgentConfig"]["permissions"];
	else delete next.permissions;
	return Object.keys(next).length > 0 ? next : undefined;
}

function switchFailed(error: unknown): never {
	throw error instanceof OrchestratorSwitchError || !(error instanceof Error) ? error : new OrchestratorSwitchError(error);
}

function orchestratorChoice(draft: ProjectSettingsDraft) {
	const { orchestratorAgent, orchestratorModel, orchestratorMode, orchestratorEffort, orchestratorPermissions } = draft;
	return { orchestratorAgent, orchestratorModel, orchestratorMode, orchestratorEffort, orchestratorPermissions };
}

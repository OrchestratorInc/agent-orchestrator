import { useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { ProjectSettingsRow, ProjectSettingsSection as SettingsGroup, ProjectSettingsValueRow } from "@aoagents/product-ui";
import { TriangleAlert } from "@/components/app-icons";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useCoderTemplates } from "../hooks/useCoderTemplates";
import { useCoderTemplateParameters } from "../hooks/useCoderTemplateParameters";
import { changedParameterOverrides, parameterOverridesUpdate } from "../lib/coder-template-parameters";
import { CoderTemplateOptions } from "./CoderTemplateOptions";
import { useOrgCoderConfig } from "../hooks/useOrgCoderConfig";
import { useProviderConnections } from "../hooks/useProviderConnections";
import { cloudProjectsQueryKey, useCloudProjectsQuery, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { defaultReviewerHarness } from "../lib/reviewer-harnesses";
import { CLOUD_AGENT_PROVIDERS, connectedCredentialType, credentialModelScope, offeredCloudAgentProviders } from "../lib/cloud-agents";
import { agentLabel } from "../lib/agent-options";
import { coderWorkspaceNamePrefixFor, isValidCoderWorkspaceNamePrefix } from "../lib/coder-workspace-name";
import { CODER_PROVIDER, ORCHESTRATOR_ON_CODER_FEATURE, PULL_REQUEST_APPROVAL_FEATURE, canManageBilling, cloudMeQueryKey, projectSandboxProvider } from "../lib/cloud-offering";
import { isCloudWorkspaceProject, isStandaloneCloudProject, projectAdditionalRepos, projectConfigText, projectRepositoryUrls, repoDirName, MAX_PROJECT_RULES_BYTES, utf8Bytes } from "../lib/cloud-project-repos";
import { CloudCpError, type CloudCpOrchestratorSandboxProvider, type CloudCpProject, type CloudCpProjectCoderConfig, type CloudCpProjectSettingsRequest } from "../lib/cloud-cp";
import { cloudProjectSettingsDraft, cloudProjectSettingsPatch, type CloudProjectRoleDraft, type CloudProjectSettingsDraft } from "../lib/cloud-project-settings";
import { AgentAvatar } from "./AgentAvatar";
import type { ProjectSettingsSaveState, ProjectSettingsSection as SettingsSection } from "./ProjectSettingsForm";
import { ProjectSettingsEditor, type ProjectAgentPickerProps, type ProjectSettingsDraft } from "./ProjectSettingsEditor";
import { OrchestratorObjectiveSettings } from "./projectbots/OrchestratorObjectiveSettings";
import { OrchestratorLookSettings } from "./projectbots/OrchestratorLookSettings";
import { OrchestratorInstructionsField } from "./ProjectInstructionsSettings";
import { OrchestratorReposSettings } from "./projectbots/OrchestratorReposSettings";
import { AgentSelectMenuItem } from "./settings/AgentSelectMenuItem";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";
import { SettingsInlineInput, SettingsRow } from "./settings/SettingsRow";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";
import { useUiStore } from "../stores/ui-store";

export const cloudProjectSettingsQueryKey = (baseUrl: string, orgId: string, projectId: string) => ["cloud-project-settings", baseUrl, orgId, projectId] as const;

export function CloudProjectSettingsAdapter({ projectId, cloudOrgId, section = "general", onSaveState, asOrchestrator = false }: {
	projectId: string;
	cloudOrgId: string;
	/** The project runs Orchestrator V2, so the form shows it as its orchestrator. */
	asOrchestrator?: boolean;
	section?: SettingsSection;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
}) {
	const { t } = useTranslation();
	const { client, ready, baseUrl } = useCloudCp();
	const query = useQuery({
		queryKey: cloudProjectSettingsQueryKey(baseUrl, cloudOrgId, projectId), enabled: ready, retry: false,
		queryFn: ({ signal }) => client.getProject(cloudOrgId, projectId, { signal }).then((response) => response.project),
	});
	const loadError = !ready ? t("settings.cloudProject.signIn") : query.isError
		? query.error instanceof Error ? query.error.message : t("settings.project.loadFailed") : undefined;
	useEffect(() => {
		if (loadError) onSaveState?.({ phase: "failed", error: loadError, retry: ready ? () => { void query.refetch({ cancelRefetch: false }); } : undefined });
	}, [loadError, onSaveState, ready, query.refetch]);
	if (loadError) return <p className="px-(--settings-row-inset) text-sm text-error" role="alert">{loadError}</p>;
	if (!query.data) return <p className="px-(--settings-row-inset) text-sm text-settings-muted">{t("settings.project.loading")}</p>;
	return <CloudSettingsAdapter key={`${cloudOrgId}/${projectId}/${asOrchestrator}`} project={query.data} section={section} onSaveState={onSaveState} asOrchestrator={asOrchestrator} />;
}

function CloudSettingsAdapter({ project, section, onSaveState, asOrchestrator }: { project: CloudCpProject; section: SettingsSection; asOrchestrator: boolean; onSaveState?: (state: ProjectSettingsSaveState) => void }) {
	const { t } = useTranslation();
	const { client, baseUrl } = useCloudCp();
	const connections = useProviderConnections();
	const opencodeCredential = connectedCredentialType(connections.data, "opencode");
	const queryClient = useQueryClient();
	const saved = useRef(cloudProjectSettingsDraft(project));
	// Orchestrator V2 names the page after the orchestrator; the project keeps its own name.
	const savedName = useRef(project.identity?.name ?? project.displayName);
	const row = useWorkspaceQuery().data?.find((candidate) => candidate.id === project.id && candidate.cloudOrgId === project.orgId);
	const projectList = useCloudProjectsQuery({ enabled: asOrchestrator });
	const editorDraft = (values: CloudProjectSettingsDraft) => ({ ...toEditorDraft(values), ...(asOrchestrator ? { displayName: savedName.current } : {}) });
	// Coder settings belong only to a project that runs on Coder: the provider
	// stored on the project, else the org's default, and only while the org's
	// offering includes coder. Any other project (and every B2C org) sees none.
	// The project's organization, which settings can open without it being the active one.
	const offering = useCloudOffering(true, project.orgId);
	const usesCoder = offering.hasCoder && projectSandboxProvider(project.config, offering) === CODER_PROVIDER;
	const standalone = isStandaloneCloudProject(project);
	const additionalRepos = projectAdditionalRepos(project.config);
	// A workspace lists its repositories as equals, the way a local workspace lists its own.
	const workspace = isCloudWorkspaceProject(project);
	// The control plane runs issue intake for every Cloud project with a
	// repository (the local daemon's AO_TRACKER_INTAKE gate is about its own
	// poller); a project without a repository has no issues.
	const intakeVisible = !standalone;
	const { org } = useCloudOrg();
	const instructionsReadOnly = org?.id === project.orgId && org.role !== undefined && !canManageBilling(org) && !project.privateOrchestrator;
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	if (section === "sandbox") return <CloudProjectSandboxSettings project={project} showDocker={usesCoder} />;
	const publish = (updated: CloudCpProject) => {
		queryClient.setQueryData(cloudProjectSettingsQueryKey(baseUrl, project.orgId, project.id), updated);
		void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
	};
	const publishLatest = async (updated: CloudCpProject) => {
		await queryClient.cancelQueries({ queryKey: cloudProjectSettingsQueryKey(baseUrl, project.orgId, project.id), exact: true });
		publish(updated);
	};
	const save = async (values: ProjectSettingsDraft) => {
		const patch = cloudProjectSettingsPatch(saved.current, { ...toCloudDraft(values), ...(asOrchestrator ? { displayName: saved.current.displayName } : {}) });
		let updated: CloudCpProject | undefined;
		const name = values.displayName.trim();
		// First, so a name another orchestrator has stops the save before anything else changes.
		if (asOrchestrator && name !== savedName.current) {
			updated = (await client.setOrchestratorIdentity(project.orgId, project.id, { name })).project;
			savedName.current = updated.identity?.name ?? name;
			// Shown at once: the rename stands even when the rest of the save fails.
			publish(updated);
		}
		if (!asOrchestrator || Object.keys(patch).length > 0) try {
			updated = (await client.updateProjectSettings(project.orgId, project.id, patch)).project;
		} catch (error) {
			// A control plane from before the co-author setting or the intake label
			// rejects it. Save the rest and put the setting back, so later saves do
			// not keep failing on it.
			const unsupported = patch.config?.coAuthorCommits !== undefined && coAuthorCommitsUnsupported(error) ? "coAuthorCommits" as const
				: patch.config?.trackerIntake?.label !== undefined && configKeyUnsupported(error, "trackerIntake.label") ? "trackerIntake" as const
				: undefined;
			if (!unsupported || !patch.config) throw error;
			const { [unsupported]: _unsupported, ...config } = patch.config;
			const rest: CloudCpProjectSettingsRequest = { ...patch };
			if (Object.keys(config).length > 0) rest.config = config;
			else delete rest.config;
			if (Object.keys(rest).length > 0) updated = (await client.updateProjectSettings(project.orgId, project.id, rest)).project;
			showGlobalToast(t(unsupported === "coAuthorCommits" ? "settings.cloudProject.coAuthorCommitsUnsupported" : "settings.cloudProject.intakeLabelUnsupported"), undefined, "error");
		}
		if (updated) {
			saved.current = cloudProjectSettingsDraft(updated);
			publish(updated);
		}
		return { values: editorDraft(saved.current) };
	};
	const extra = usesCoder || intakeVisible ? <>
		{intakeVisible ? <CloudIntakeStatus project={project} /> : null}
		{usesCoder ? <CloudProjectCoderSettings project={project} /> : null}
	</> : undefined;
	const instructionsField = (field: "agentRules" | "orchestratorRules") => asOrchestrator ? <OrchestratorInstructionsField
		field={field}
		draftKey={`${project.orgId}/${project.id}`}
		value={projectConfigText(project.config, field)}
		readOnlyMessage={instructionsReadOnly ? t("settings.cloudProject.instructionsAdminOnly") : undefined}
		validate={(text) => utf8Bytes(text) > MAX_PROJECT_RULES_BYTES ? t("settings.cloudProject.instructionsTooLong") : undefined}
		save={async (config) => {
			const { project: updated } = await client.updateProjectSettings(project.orgId, project.id, { config });
			await publishLatest(updated);
			return projectConfigText(updated.config, field);
		}}
	/> : undefined;
	// An orchestrator made without a repository has pull requests once one is added.
	const hasRepository = !standalone || (asOrchestrator && additionalRepos.length > 0);
	return <ProjectSettingsEditor initialValues={editorDraft(cloudProjectSettingsDraft(project))} section={section}
		// A standalone project has no repository, so no branches or pull requests to configure.
		capabilities={{ workflow: hasRepository, sessionPrefix: true, intake: intakeVisible, reviewer: true, requiredAgents: true, workersRequestReview: hasRepository, coAuthorCommits: hasRepository, orchestrator: asOrchestrator, nameLimit: 120, requiredBranch: true, runtimeDefaults: true, orchestratorBypasses: project.orchestratorMode === "v2" }}
		repository={standalone ? undefined : project.repositoryUrl}
		details={[
			{ label: t("settings.project.id"), value: project.id },
			{ label: t("settings.project.kind"), value: standalone ? t("settings.project.kind.cloudStandalone", { defaultValue: "Cloud, without a repository" }) : workspace ? t("settings.project.kind.cloudWorkspace", { defaultValue: "Cloud workspace" }) : t("settings.project.kind.cloud") },
			// A standalone project's repository URL is only a placeholder.
			...(workspace ? [] : [standalone
				? { label: t("settings.project.repo"), value: t("settings.cloudProject.noRepository", { defaultValue: "No repository" }) }
				: { label: t("settings.project.repo"), value: project.repositoryUrl, href: project.repositoryUrl },
			...additionalRepos.map((repo, index) => ({ label: t("settings.cloudProject.additionalRepositoryN", { defaultValue: "Additional repository {{number}}", number: index + 1 }), value: repo.url, href: repo.url }))]),
		]}
		workspaceRepos={workspace ? projectRepositoryUrls(project).map((url) => ({ name: repoDirName(url), relativePath: repoDirName(url), repo: url })) : undefined}
		generalExtra={extra} orchestratorExtra={extra}
		pullRequestExtra={hasRepository && offering.features.includes(PULL_REQUEST_APPROVAL_FEATURE)
			? <PullRequestApprovalSwitch project={project} locked={offering.role !== "owner" && offering.role !== "admin"} /> : undefined}
		look={asOrchestrator ? (nameField) => <OrchestratorLookSettings nameField={nameField} projectId={project.id} target={{ cloudOrgId: project.orgId }} look={project.identity?.color}
			onSaved={(updated) => { if (updated) publish(updated as CloudCpProject); }} /> : undefined}
		objective={asOrchestrator ? <OrchestratorObjectiveSettings projectId={project.id} target={{ cloudOrgId: project.orgId }} identity={project.identity}
			readOnlyMessage={instructionsReadOnly ? t("settings.cloudProject.objectiveAdminOnly") : undefined}
			onSaved={async (updated) => { if (updated) await publishLatest(updated as CloudCpProject); }} /> : undefined}
		instructions={instructionsField("orchestratorRules")}
		workerInstructions={instructionsField("agentRules")}
		repositories={!asOrchestrator ? undefined : row
			? <OrchestratorReposSettings workspace={row} name={project.identity?.name ?? project.displayName} color={project.identity?.color} target={{ cloudOrgId: project.orgId }} />
			: projectList.isLoading
				? <p className="px-(--settings-row-inset) text-sm text-settings-muted">{t("settings.project.loading")}</p>
				: <div className="flex flex-wrap items-center gap-3 px-(--settings-row-inset)">
					<p role="alert" className="text-sm text-error">{t("settings.cloudProject.repositoriesUnavailable")}</p>
					<Button type="button" size="sm" variant="secondary" onClick={() => { void projectList.refetch(); }}>{t("settings.compute.retry")}</Button>
				</div>}
		modelScope={(agent) => agent === "opencode" && opencodeCredential ? credentialModelScope(opencodeCredential) : ""}
		// The models offered are Cloud's for the account, so a saved model is one its sessions run.
		cloudOrgId={project.orgId}
		// Without a project reviewer, the worker agent's default reviewer runs, as on local projects.
		defaultReviewer={(draft) => defaultReviewerHarness(draft.workerAgent, true)}
		autoReviewDescription={t("settings.cloudProject.autoReviewDescription")}
		// The control plane takes only issues from the repository's owners, members and collaborators, and labelled ones agents opened.
		intakeDescription={t("settings.cloudProject.intakeDescription")} renderAgent={(props) => <CloudAgentPicker {...props} />}
		save={save} onSaveState={onSaveState} />;
}

const APPROVAL_READ_TIMEOUT_MS = 15_000;

// Cached apart from the project, which a late answer to another save can put back to an older one.
function PullRequestApprovalSwitch({ project, locked }: { project: CloudCpProject; locked: boolean }) {
	const { t } = useTranslation();
	const { client, baseUrl } = useCloudCp();
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const approvals = {
		queryKey: ["cloud-project-approvals", baseUrl, project.orgId, project.id],
		// Takes no signal: leaving the page would end the read below with the placeholder as its answer.
		queryFn: async () => {
			const response = await client.getProject(project.orgId, project.id, { signal: AbortSignal.timeout(APPROVAL_READ_TIMEOUT_MS) });
			return response.project.config?.allowPullRequestApprovalAndMerge ?? false;
		},
		staleTime: 0,
		gcTime: Infinity,
		retry: false,
	};
	const allowed = useQuery({ ...approvals, initialData: project.config?.allowPullRequestApprovalAndMerge ?? false });
	const mutationKey = ["cloud-project-approvals-save", baseUrl, project.orgId, project.id];
	const saving = useMutationState({ filters: { mutationKey, status: "pending" }, select: (mutation) => mutation.state.variables === true });
	const save = useMutation({
		mutationKey,
		mutationFn: (allowPullRequestApprovalAndMerge: boolean) => client.updateProjectSettings(project.orgId, project.id, { config: { allowPullRequestApprovalAndMerge } }),
		onSuccess: async (response) => {
			await queryClient.cancelQueries({ queryKey: approvals.queryKey });
			const allowPullRequestApprovalAndMerge = response.project.config?.allowPullRequestApprovalAndMerge ?? false;
			queryClient.setQueryData(approvals.queryKey, allowPullRequestApprovalAndMerge);
			queryClient.setQueryData<CloudCpProject>(cloudProjectSettingsQueryKey(baseUrl, project.orgId, project.id), (current) =>
				current && { ...current, config: { ...current.config, allowPullRequestApprovalAndMerge } });
		},
		onError: async (error, wanted) => {
			const forbidden = error instanceof CloudCpError && error.status === 403 && error.code === "forbidden";
			const refused = error instanceof CloudCpError && error.status >= 400 && error.status < 500;
			if (forbidden) void queryClient.invalidateQueries({ queryKey: cloudMeQueryKey });
			await queryClient.cancelQueries({ queryKey: approvals.queryKey });
			if (!refused) queryClient.setQueryData(approvals.queryKey, true);
			void queryClient.fetchQuery(approvals).catch(() => undefined).then((current) => {
				if (current === wanted) return;
				showGlobalToast(t(forbidden ? "settings.cloudProject.pullRequestApprovalForbidden" : current !== undefined || refused ? "settings.project.saveFailed" : "settings.cloudProject.pullRequestApprovalUnconfirmed"),
					!forbidden && error instanceof Error ? error.message : undefined, "error");
			});
		},
	});
	const label = t("settings.project.pullRequestApproval");
	return <SettingsRow label={label} description={t("settings.project.pullRequestApprovalDescription")}>
		<Switch id="project-pull-request-approval" aria-label={label} disabled={locked || saving.length > 0 || allowed.isFetching}
			checked={saving.includes(true) || allowed.data || (allowed.isError && project.config?.allowPullRequestApprovalAndMerge === true)}
			onCheckedChange={(checked) => save.mutate(checked)} />
	</SettingsRow>;
}

/**
 * A control plane that predates the co-author setting rejects it as an unknown
 * one, with exactly this answer. Any other failure, even one that names the
 * setting, is a failure to save and is reported as one.
 */
function coAuthorCommitsUnsupported(error: unknown): boolean {
	return configKeyUnsupported(error, "config.coAuthorCommits");
}

/** A control plane's answer to a settings key it does not know yet. */
function configKeyUnsupported(error: unknown, path: string): boolean {
	return error instanceof CloudCpError && error.status === 422 && error.code === "validation_error" &&
		error.message === `unsupported or null ${path}`;
}

type SandboxConfigKey = "sandboxDocker" | "agentsCanUseSudo";

/**
 * Project settings > Sandbox: what an agent may do inside the project's
 * sandboxes. Docker is on unless the project says false (projects from before
 * the setting keep it); sudo is off unless the project says true. Docker is a
 * Coder sandbox feature, so it shows only on a project that runs on Coder.
 */
export function CloudProjectSandboxSettings({ project, showDocker }: { project: CloudCpProject; showDocker: boolean }) {
	const { t } = useTranslation();
	// The control plane that has these settings always says whether the user
	// may change them (canEditSandbox); without it the server has none, and its
	// agents may well have sudo, so no row claims a value. false means this user
	// may not change them. Read from the current project: a save or refetch puts
	// the server's answer there.
	const serverHasSettings = typeof project.canEditSandbox === "boolean";
	// A save refused with sandbox_settings_forbidden (a role lowered after the
	// page loaded) makes both switches read-only and reads the project again.
	// Once that read says whether the user may edit (canEditSandbox), it alone
	// decides, so a role restored later makes them editable again.
	const { baseUrl } = useCloudCp();
	const queryClient = useQueryClient();
	const [forbidden, setForbidden] = useState(false);
	const onForbidden = () => {
		setForbidden(true);
		const queryKey = cloudProjectSettingsQueryKey(baseUrl, project.orgId, project.id);
		void queryClient.refetchQueries({ queryKey }).then(() => {
			if (typeof queryClient.getQueryData<CloudCpProject>(queryKey)?.canEditSandbox === "boolean") setForbidden(false);
		}, () => undefined);
	};
	const rowProps = { project, serverHasSettings, readOnly: forbidden || project.canEditSandbox === false, onForbidden };
	return <SettingsGroup title={t("settings.project.sandbox.title")} titleHidden grouped>
		{showDocker ? <SandboxSwitchRow {...rowProps} configKey="sandboxDocker" id="project-sandbox-docker"
			label={t("settings.project.sandbox.docker")} description={t("settings.project.sandbox.dockerDescription")}
			checkedOf={(config) => config?.sandboxDocker !== false} /> : null}
		<SandboxSwitchRow {...rowProps} configKey="agentsCanUseSudo" id="project-sandbox-sudo"
			label={t("settings.project.sandbox.sudo")} description={t("settings.project.sandbox.sudoDescription")}
			checkedOf={(config) => config?.agentsCanUseSudo === true} />
	</SettingsGroup>;
}

/**
 * One sandbox switch, saved on change with only its own key. A control plane
 * from before the setting rejects the key; the switch then says so and stays
 * disabled instead of flipping back on every try.
 */
function SandboxSwitchRow({ project, serverHasSettings, readOnly, onForbidden, configKey, id, label, description, checkedOf }: {
	project: CloudCpProject;
	serverHasSettings: boolean;
	readOnly: boolean;
	onForbidden: () => void;
	configKey: SandboxConfigKey;
	id: string;
	label: string;
	description: string;
	checkedOf: (config: CloudCpProject["config"]) => boolean;
}) {
	const { t } = useTranslation();
	const { client, baseUrl } = useCloudCp();
	const queryClient = useQueryClient();
	// The confirmed value is the current project's: a save or refetch puts the
	// server's answer there.
	const saved = checkedOf(project.config);
	const [unsupported, setUnsupported] = useState(false);
	// One sandbox save at a time across both rows: each response carries the
	// whole project and is written to the cache, so overlapping saves could
	// land out of order and show the other switch's old value.
	const mutationKey = ["cloud-project-sandbox-settings", baseUrl, project.orgId, project.id];
	const anySaving = useIsMutating({ mutationKey }) > 0;
	const save = useMutation({
		mutationKey,
		mutationFn: (value: boolean) => client.updateProjectSettings(project.orgId, project.id, { config: { [configKey]: value } }),
		onSuccess: async (response) => {
			// A read that started before the save would otherwise land after it
			// and put the old value back.
			const settingsKey = cloudProjectSettingsQueryKey(baseUrl, project.orgId, project.id);
			await queryClient.cancelQueries({ queryKey: settingsKey });
			queryClient.setQueryData(settingsKey, response.project);
			void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
		},
		onError: (error) => {
			if (configKeyUnsupported(error, `config.${configKey}`)) setUnsupported(true);
			else if (error instanceof CloudCpError && error.status === 403 && error.code === "sandbox_settings_forbidden") onForbidden();
		},
	});
	// The value being saved shows until the save settles; a failed one goes back.
	const shown = save.isPending && save.variables !== undefined ? save.variables : saved;
	// The description stays; why the switch cannot change, or that a save
	// failed, goes under it. The server's own words (English) are the tooltip.
	const status = unsupported || !serverHasSettings ? t("settings.project.sandbox.unsupported") : readOnly ? t("settings.project.sandbox.readOnly") : undefined;
	const shownDescription = status ? <>
		{description}
		<span className="block">{status}</span>
	</> : save.isError ? <>
		{description}
		<span className="block text-error" role="alert" title={save.error instanceof Error ? save.error.message : undefined}>
			{t("settings.project.saveFailed")}
		</span>
	</> : description;
	if (!serverHasSettings) return <SettingsRow label={label} description={shownDescription} />;
	return <SettingsRow label={label} description={shownDescription}>
		<Switch id={id} aria-label={label} checked={shown} disabled={unsupported || readOnly || anySaving}
			onCheckedChange={(checked) => save.mutate(checked)} />
	</SettingsRow>;
}

/** The coder config the control plane stores on a project (config.coder). */
function coderConfigOf(project: CloudCpProject): CloudCpProjectCoderConfig | undefined {
	const coder = project.config?.coder;
	return coder && typeof coder === "object" ? (coder as CloudCpProjectCoderConfig) : undefined;
}

/** The project's Coder template, fixed at creation and shown read-only. Rendered only for a Coder project. */
export function CloudProjectCoderSettings({ project }: { project: CloudCpProject }) {
	const { t } = useTranslation();
	const coder = coderConfigOf(project);
	const templateId = coder?.templateId?.trim() ?? "";
	const { templates, isLoading: templatesLoading } = useCoderTemplates(project.orgId, templateId !== "");
	const template = templates.find((candidate) => candidate.id === templateId);
	// The template's name, with its id secondary; the bare id when the list
	// can't load or no longer has it.
	const templateName = template ? template.displayName || template.name : "";
	// No project template only blocks sessions for a bring-your-own-Coder org
	// without an org-default template (the control plane's
	// coder_template_required). Otherwise the deployment or org default applies,
	// and non-Coder providers need no template at all.
	const orgCoder = useOrgCoderConfig(true, project.orgId);
	const orgCoderConfig = orgCoder.data as { templateId?: string; defaultTemplateId?: string } | null | undefined;
	const orgDefaultTemplateId = (orgCoderConfig?.templateId ?? orgCoderConfig?.defaultTemplateId ?? "").trim();
	const templateRequired = templateId === "" && orgCoderConfig != null && orgDefaultTemplateId === "";
	// Where the orchestrator runs is a choice only an org that may run Coder as
	// its own gets, from a control plane that offers both (offering feature).
	const offering = useCloudOffering();
	const orchestratorChoice = offering.features.includes(ORCHESTRATOR_ON_CODER_FEATURE);
	return <SettingsGroup title={t("settings.project.coderTitle")} grouped>
		<ProjectSettingsRow label={t("settings.project.coderTemplate")}>
			{templateId !== "" ? (
				templateName ? (
					<span className="settings-row-value flex min-w-0 items-baseline justify-end gap-2" title={templateId}>
						<span className="shrink-0">{templateName}</span>
						<span className="min-w-0 truncate font-mono text-xs text-settings-muted" data-testid="coder-template-id">{templateId}</span>
					</span>
				) : (
					<span className="settings-row-value font-mono" title={templateId}>{templatesLoading ? "…" : templateId}</span>
				)
			) : templateRequired ? (
				<span className="settings-row-value flex items-center gap-1.5 text-error" role="alert">
					<TriangleAlert className="size-icon-md shrink-0" aria-hidden="true" />
					{t("settings.project.coderTemplateMissing")}
				</span>
			) : (
				<span className="settings-row-value">{orgCoder.isLoading ? "…" : t("settings.project.coderTemplateDefault")}</span>
			)}
		</ProjectSettingsRow>
		{coder?.size ? <ProjectSettingsValueRow label={t("settings.project.coderSize")} value={coder.size} /> : null}
		{orchestratorChoice ? <OrchestratorSandboxProviderRow project={project} /> : null}
		{/* Workspace naming is a bring-your-own-Coder control; an existing
		    prefix stays visible so it can still be cleared. */}
		{orgCoderConfig != null || (coder?.workspaceNamePrefix?.trim() ?? "") !== "" ? (
			<CoderWorkspaceNamePrefixRow project={project} />
		) : null}
		{templateId !== "" ? <CoderTemplateParametersSettings project={project} templateId={templateId} /> : null}
	</SettingsGroup>;
}

/** Where the project keeps its orchestrator: "coder", or the instant VM it gets by default. */
function orchestratorSandboxProviderOf(project: CloudCpProject): CloudCpOrchestratorSandboxProvider {
	return project.config?.orchestratorSandboxProvider === "coder" ? "coder" : "freestyle";
}

/**
 * Where the project's orchestrator runs (config.orchestratorSandboxProvider): an
 * instant VM, the default, or Coder, placed the way the project's workers are.
 * The workers run on Coder either way. Saves on change through the settings
 * patch; the next orchestrator started picks it up and one already running
 * stays where it is. Shown in a Coder project's settings when the offering
 * lists orchestrator-on-coder.
 */
function OrchestratorSandboxProviderRow({ project }: { project: CloudCpProject }) {
	const { t } = useTranslation();
	const { client, baseUrl } = useCloudCp();
	const queryClient = useQueryClient();
	const [saved, setSaved] = useState(() => orchestratorSandboxProviderOf(project));
	const save = useMutation({
		mutationFn: (orchestratorSandboxProvider: CloudCpOrchestratorSandboxProvider) =>
			client.updateProjectSettings(project.orgId, project.id, { config: { orchestratorSandboxProvider } }),
		onSuccess: (response) => {
			setSaved(orchestratorSandboxProviderOf(response.project));
			queryClient.setQueryData(cloudProjectSettingsQueryKey(baseUrl, project.orgId, project.id), response.project);
			void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
		},
	});
	// The choice being saved shows until the save settles; a failed one goes back.
	const shown = save.isPending && save.variables ? save.variables : saved;
	const label = t("settings.project.orchestratorSandbox.label");
	const description = save.isError ? (
		<span className="text-error" role="alert">
			{save.error instanceof Error ? save.error.message : t("settings.project.saveFailed")}
		</span>
	) : t("settings.project.orchestratorSandbox.description");
	return <SettingsRow label={label} description={description}>
		<SettingsOptionMenu aria-label={label} value={shown} disabled={save.isPending}
			options={[
				{ value: "freestyle", label: t("settings.project.orchestratorSandbox.freestyle") },
				{ value: "coder", label: t("settings.project.orchestratorSandbox.coder") },
			]}
			onChange={(provider) => { if (provider !== shown) save.mutate(provider); }} />
	</SettingsRow>;
}

/**
 * The project's "Template options": its saved `coder.parameters` over the
 * template's defaults. Autosaves like the other inline fields, sending the whole
 * map (the endpoint replaces it, so a key reset to its default or no longer
 * declared is simply left out). Only new sessions pick the values up. Hidden
 * when the template has no parameters or the control plane predates the route.
 */
function CoderTemplateParametersSettings({ project, templateId }: { project: CloudCpProject; templateId: string }) {
	const { t } = useTranslation();
	const { client, baseUrl } = useCloudCp();
	const queryClient = useQueryClient();
	const { parameters } = useCoderTemplateParameters(project.orgId, templateId);
	const saved = useRef<Record<string, string>>(coderConfigOf(project)?.parameters ?? {});
	// null until the first edit: the controls show the saved values over the
	// template defaults, and nothing is sent until the user changes one.
	const [draft, setDraft] = useState<Record<string, string> | null>(null);
	const shown = draft ?? changedParameterOverrides(parameters, saved.current);
	const save = useMutation({
		mutationFn: (patch: Record<string, string>) =>
			client.updateProjectSettings(project.orgId, project.id, { config: { coder: { parameters: patch } } }),
		onSuccess: (response, patch) => {
			saved.current = coderConfigOf(response.project)?.parameters ?? patch;
			queryClient.setQueryData(cloudProjectSettingsQueryKey(baseUrl, project.orgId, project.id), response.project);
			void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
		},
	});
	const { mutate, isPending, isError } = save;
	const patch = draft === null ? undefined : parameterOverridesUpdate(parameters, saved.current, draft);
	const patchKey = patch ? JSON.stringify(patch) : "";
	const failedKey = isError && save.variables ? JSON.stringify(save.variables) : "";
	useEffect(() => {
		// Only send a change, once; a failed patch waits for another edit.
		if (!patch || isPending || patchKey === failedKey) return;
		const timeout = window.setTimeout(() => mutate(patch), 650);
		return () => window.clearTimeout(timeout);
		// patchKey stands in for patch, which is a fresh object every render.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [patchKey, failedKey, isPending, mutate]);
	return (
		<div className="settings-content-row">
			<CoderTemplateOptions
				orgId={project.orgId}
				templateId={templateId}
				overrides={shown}
				onChange={setDraft}
				repositoryUrls={isStandaloneCloudProject(project) ? [] : [project.repositoryUrl, ...projectAdditionalRepos(project.config).map((repo) => repo.url)]}
				projectWorkingDirectory={projectConfigText(project.config, "workingDirectory")}
				footer={save.isError ? (
					<p className="text-xs text-error" role="alert">
						{save.error instanceof Error ? save.error.message : t("settings.project.saveFailed")}
					</p>
				) : (
					<p className="text-xs text-settings-muted">{t("coder.templateOptions.settingsHint")}</p>
				)}
			/>
		</div>
	);
}

/**
 * The project's Coder workspace name prefix, the one Coder setting editable
 * after creation. Autosaves like the other inline settings fields; only new
 * sessions pick it up. Shown when the project runs on Coder (its parent is).
 */
function CoderWorkspaceNamePrefixRow({ project }: { project: CloudCpProject }) {
	const { t } = useTranslation();
	const { client, baseUrl } = useCloudCp();
	const queryClient = useQueryClient();
	const coder = coderConfigOf(project);
	const savedPrefix = useRef(coder?.workspaceNamePrefix?.trim() ?? "");
	const [draft, setDraft] = useState(savedPrefix.current);
	const trimmed = draft.trim();
	const invalid = !isValidCoderWorkspaceNamePrefix(trimmed);
	const save = useMutation({
		mutationFn: (workspaceNamePrefix: string) =>
			client.updateProjectSettings(project.orgId, project.id, { config: { coder: { workspaceNamePrefix } } }),
		onSuccess: (response, workspaceNamePrefix) => {
			savedPrefix.current = coderConfigOf(response.project)?.workspaceNamePrefix?.trim() ?? workspaceNamePrefix;
			queryClient.setQueryData(cloudProjectSettingsQueryKey(baseUrl, project.orgId, project.id), response.project);
			void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
		},
	});
	const { mutate, isPending, isError, reset } = save;
	const failedValue = isError ? save.variables : undefined;
	useEffect(() => {
		// Editing back to the saved value clears a stale save error.
		if (trimmed === savedPrefix.current) {
			if (isError) reset();
			return;
		}
		// Only send a valid change, once; a failed value waits for an edit.
		if (invalid || isPending || trimmed === failedValue) return;
		const timeout = window.setTimeout(() => mutate(trimmed), 650);
		return () => window.clearTimeout(timeout);
	}, [failedValue, invalid, isError, isPending, mutate, reset, trimmed]);
	const label = t("coder.workspacePrefix.label");
	// The hint, or the reason the value cannot be saved, is the row's description.
	const description = invalid ? (
		<span className="text-error" role="alert">{t("coder.workspacePrefix.invalid")}</span>
	) : save.isError ? (
		<span className="text-error" role="alert">
			{save.error instanceof Error ? save.error.message : t("settings.project.saveFailed")}
		</span>
	) : t("coder.workspacePrefix.settingsHint");
	return <SettingsRow label={label} description={description}>
		<SettingsInlineInput id="coderWorkspaceNamePrefix" label={label} value={draft} placeholder={coderWorkspaceNamePrefixFor(project.displayName)} onChange={setDraft} />
	</SettingsRow>;
}

function CloudAgentPicker({ role, draft, value, disabled, onChange }: ProjectAgentPickerProps) {
	const { t } = useTranslation();
	// Show the agent a reviewer actually runs with when none is chosen.
	const shown = value || (role === "reviewer" ? defaultReviewerHarness(draft.workerAgent, true) : "");
	const { chatHarnesses } = useCloudOffering();
	const offered = offeredCloudAgentProviders(chatHarnesses).filter((agent) => role !== "reviewer" || agent !== "grok");
	const agents = CLOUD_AGENT_PROVIDERS.filter((agent) => offered.includes(agent) || agent === shown).map((agent) => ({
		value: agent, label: agentLabel(agent), icon: <AgentAvatar provider={agent} className="size-icon-md" decorative />, disabled: !offered.includes(agent),
	}));
	const label = role === "orchestrator" ? t("settings.project.defaultOrchestrator") : role === "worker" ? t("settings.project.defaultWorker") : `${t(`settings.models.${role}Role`)} ${t("settings.project.agent").toLocaleLowerCase()}`;
	return <SettingsOptionMenu aria-label={label}
		disabled={disabled} value={shown} placeholder={t("settings.cloudProject.sessionSelection")}
		// The worker and orchestrator need an agent, as on local projects; a
		// reviewer can follow the worker agent's default.
		options={role === "reviewer" ? [{ value: "", label: t("settings.cloudProject.sessionAgent") }, ...agents] : agents}
		triggerClassName="w-fit" menuClassName="settings-agent-menu-surface" menuItemClassName="settings-agent-menu-item"
		renderMenuItem={(option, selected) => <AgentSelectMenuItem agentId={option.value || undefined} label={option.label} selected={selected} />}
		onChange={onChange} />;
}

function toEditorDraft(values: CloudProjectSettingsDraft): ProjectSettingsDraft {
	return {
		displayName: values.displayName, defaultBranch: values.defaultBranch, autoReview: values.autoReview,
		sessionPrefix: values.sessionPrefix, workersRequestReview: values.workersRequestReview, coAuthorCommits: values.coAuthorCommits, digestEnabled: values.digestEnabled,
		intakeEnabled: values.intake.enabled, intakeRepo: values.intake.repo, intakeAssignee: values.intake.assignee, intakeLabel: values.intake.label,
		workerAgent: values.worker.agent, orchestratorAgent: values.orchestrator.agent, reviewerHarness: values.reviewer.agent,
		workerModel: values.worker.agentConfig.model, orchestratorModel: values.orchestrator.agentConfig.model, reviewerModel: values.reviewer.agentConfig.model,
		workerMode: values.worker.agentConfig.mode, orchestratorMode: values.orchestrator.agentConfig.mode, reviewerMode: values.reviewer.agentConfig.mode,
		workerEffort: values.worker.agentConfig.effort, orchestratorEffort: values.orchestrator.agentConfig.effort, reviewerEffort: values.reviewer.agentConfig.effort,
		workerPermissions: values.worker.agentConfig.permissions, orchestratorPermissions: values.orchestrator.agentConfig.permissions, reviewerPermissions: values.reviewer.agentConfig.permissions,
	};
}

const CLOUD_PROJECT_EFFORTS = ["", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const satisfies readonly CloudProjectRoleDraft["agentConfig"]["effort"][];
const isCloudProjectEffort = (effort: string): effort is (typeof CLOUD_PROJECT_EFFORTS)[number] => (CLOUD_PROJECT_EFFORTS as readonly string[]).includes(effort);

function toCloudDraft(values: ProjectSettingsDraft): CloudProjectSettingsDraft {
	const role = (name: "worker" | "orchestrator" | "reviewer"): CloudProjectRoleDraft => {
		const agent = name === "reviewer" ? values.reviewerHarness : values[`${name}Agent`];
		const model = values[`${name}Model`];
		const mode = values[`${name}Mode`];
		const effort = values[`${name}Effort`];
		const permissions = values[`${name}Permissions`];
		const provider = agent === "" ? "" : CLOUD_AGENT_PROVIDERS.find((provider) => provider === agent);
		if (provider === undefined) throw new Error("Unsupported Cloud agent");
		if (mode !== "" && mode !== "plan" && mode !== "ask") throw new Error("Unsupported Cloud mode");
		if (!isCloudProjectEffort(effort)) throw new Error("Unsupported Cloud effort");
		if (permissions !== "" && permissions !== "default" && permissions !== "auto" && permissions !== "accept-edits" && permissions !== "bypass-permissions") throw new Error("Unsupported Cloud permissions");
		return { agent: provider, agentConfig: { model, mode, effort, permissions } };
	};
	return {
		displayName: values.displayName, defaultBranch: values.defaultBranch, sessionPrefix: values.sessionPrefix, autoReview: values.autoReview,
		workersRequestReview: values.workersRequestReview ?? false,
		coAuthorCommits: values.coAuthorCommits ?? true,
		digestEnabled: values.digestEnabled ?? false,
		intake: { enabled: values.intakeEnabled, repo: values.intakeRepo, assignee: values.intakeAssignee, label: values.intakeLabel ?? "" },
		worker: role("worker"), orchestrator: role("orchestrator"), reviewer: role("reviewer"),
	};
}

/** When issue intake last looked for issues, or why it could not. */
function CloudIntakeStatus({ project }: { project: CloudCpProject }) {
	const { t } = useTranslation();
	const { client, ready, baseUrl } = useCloudCp();
	const status = useQuery({
		queryKey: ["cloud-project-intake", baseUrl, project.orgId, project.id],
		enabled: ready && project.config.trackerIntake?.enabled === true,
		refetchInterval: 60_000,
		retry: false,
		queryFn: ({ signal }) => client.getProjectIntakeStatus(project.orgId, project.id, { signal }),
	});
	if (!status.data?.enabled || !status.data.lastError) return null;
	return <p className="px-(--settings-row-inset) text-xs text-error" role="alert">{t("settings.cloudProject.intakeLastError", { error: status.data.lastError })}</p>;
}

import { apiErrorException } from "../lib/api-error-exception";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Plus, Trash2 } from "@/components/app-icons";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ProjectSettingsSection } from "@aoagents/product-ui";
import type { components } from "../../api/schema";
import { cloudProjectsQueryKey, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { clearTerminateSessionState } from "../hooks/useTerminateSession";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { aoBridge } from "../lib/bridge";
import { clientForSessionHost } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";
import type { CloudCpProject } from "../lib/cloud-cp";
import { BOAT_PROVIDER, CODER_PROVIDER, FREESTYLE_PROVIDER, canManageBilling, projectSandboxProvider } from "../lib/cloud-offering";
import {
	DEFAULT_CLOUD_CLEANUP_STEP_TIMEOUT_MINUTES, DEFAULT_SETUP_STEP_TIMEOUT_MINUTES, MAX_SCRIPT_STEP_TIMEOUT_MINUTES, MIN_SCRIPT_STEP_TIMEOUT_MINUTES, gitHubFullName, parseLocalScriptStep,
	parseScriptSteps, projectAdditionalRepos, repoDirName, scriptStepTimeoutMinutes, serializeLocalScriptStep, serializeScriptSteps, type ScriptStepDraft,
} from "../lib/cloud-project-repos";
import { cn } from "../lib/utils";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";
import { SettingsRow } from "./settings/SettingsRow";
import { cloudProjectSettingsQueryKey } from "./CloudProjectSettingsForm";
import { projectQueryKey } from "../lib/project-query-key";
import type { ProjectSettingsSaveState } from "./ProjectSettingsForm";
import { Button } from "./ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";

type Project = components["schemas"]["Project"];
type ScriptKind = "setup" | "cleanup";

export function ProjectScriptsSettings({ projectId, hostId, onSaveState, asOrchestrator = false }: { projectId: string; hostId?: HostId; onSaveState?: (state: ProjectSettingsSaveState) => void; asOrchestrator?: boolean }) {
	const { t } = useTranslation();
	const client = useQueryClient();
	const query = useQuery({
		queryKey: projectQueryKey(projectId, hostId),
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{id}", { params: { path: { id: projectId } } });
			if (error) throw apiErrorException(error);
			if (data?.status !== "ok") throw new Error(t(asOrchestrator ? "settings.orchestrator.degraded" : "settings.project.degraded"));
			return data.project as Project;
		},
	});
	if (query.isLoading) return <p className="px-(--settings-row-inset) text-sm text-settings-muted">{t(asOrchestrator ? "settings.orchestrator.loading" : "settings.project.loading")}</p>;
	if (query.isError || !query.data) return <p role="alert" className="px-(--settings-row-inset) text-sm text-error">{query.error instanceof Error ? query.error.message : t(asOrchestrator ? "settings.orchestrator.loadFailed" : "settings.project.loadFailed")}</p>;
	const project = query.data;
	const scratch = project.kind === "scratch";
	const save = async (steps: ScriptSteps) => {
		// A local step always runs in the project's own workspace; its own time
		// limit is stored with it, as a Cloud step's is.
		const scripts = {
			postCreate: steps.postCreate.map(serializeLocalScriptStep),
			...(steps.preRemove && { preRemove: steps.preRemove.map(serializeLocalScriptStep) }),
		};
		const daemon = clientForSessionHost(hostId);
		const current = await daemon.GET("/api/v1/projects/{id}", { params: { path: { id: project.id } } });
		if (current.error) throw apiErrorException(current.error);
		if (current.data?.status !== "ok" || !current.data.project) throw new Error(t(asOrchestrator ? "settings.orchestrator.degraded" : "settings.project.degraded"));
		const latest = current.data.project as Project;
		const { error } = await daemon.PUT("/api/v1/projects/{id}", {
			params: { path: { id: project.id } },
			body: { displayName: latest.name, config: { ...latest.config, ...scripts } },
		});
		if (error) throw apiErrorException(error);
	};
	return <ScriptsEditor key={projectId} projectId={project.id} hostId={hostId} scratch={scratch} postCreate={localSteps(project.config?.postCreate)} preRemove={localSteps(project.config?.preRemove)}
		save={save} onSaveState={onSaveState} onSaved={() => {
			void client.invalidateQueries({ queryKey: projectQueryKey(projectId, hostId) });
			void client.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
		}} />;
}

/**
 * A Cloud project's Setup and Cleanup commands: the same settings and editor as
 * a local project, stored on the Cloud project (config.postCreate and
 * config.preRemove) and run by the session's worker. Setup runs once per
 * session after the checkout; Cleanup runs before the workspace is deleted,
 * which today only a Coder workspace supports.
 */
export function CloudProjectScriptsSettings({ projectId, cloudOrgId, onSaveState }: { projectId: string; cloudOrgId: string; onSaveState?: (state: ProjectSettingsSaveState) => void }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { client, ready, baseUrl } = useCloudCp();
	const offering = useCloudOffering();
	const { org } = useCloudOrg();
	// Setup and Cleanup run in every member's later sessions, so only owners and
	// admins change them (the control plane enforces it too). A role the
	// renderer does not know yet leaves the decision to the server.
	const readOnly = org?.id === cloudOrgId && org.role !== undefined && !canManageBilling(org);
	const queryKey = cloudProjectSettingsQueryKey(baseUrl, cloudOrgId, projectId);
	const query = useQuery({
		queryKey, enabled: ready, retry: false,
		queryFn: ({ signal }) => client.getProject(cloudOrgId, projectId, { signal }).then((response) => response.project),
	});
	if (!ready) return <p role="alert" className="px-(--settings-row-inset) text-sm text-error">{t("settings.cloudProject.signIn")}</p>;
	if (query.isLoading) return <p className="px-(--settings-row-inset) text-sm text-settings-muted">{t("settings.project.loading")}</p>;
	if (query.isError || !query.data) return <p role="alert" className="px-(--settings-row-inset) text-sm text-error">{query.error instanceof Error ? query.error.message : t("settings.project.loadFailed")}</p>;
	const project: CloudCpProject = query.data;
	// A step can run in any of the project's repositories: the main one (the
	// default) or one of the additional ones checked out beside it, named by the
	// folder it checks out into.
	const repositories = projectAdditionalRepos(project.config).map((repo) => ({ folder: repoDirName(repo.url), label: gitHubFullName(repo.url) ?? repo.url }));
	const save = async (steps: ScriptSteps) => {
		// Settings merge objects but replace arrays, so only the two lists are sent;
		// an empty list clears it. Every other config key stays as stored.
		const response = await client.updateProjectSettings(project.orgId, project.id, {
			config: { postCreate: serializeScriptSteps(steps.postCreate), preRemove: serializeScriptSteps(steps.preRemove ?? []) },
		});
		queryClient.setQueryData(queryKey, response.project);
	};
	return <ScriptsEditor key={`${cloudOrgId}/${projectId}`} scratch={false}
		postCreate={parseScriptSteps(project.config?.postCreate, project.repositoryUrl)} preRemove={parseScriptSteps(project.config?.preRemove, project.repositoryUrl)}
		repositories={repositories}
		cloud={{ cleanupRuns: cleanupRunsOn(projectSandboxProvider(project.config, offering)), readOnly }}
		save={save} onSaveState={onSaveState} onSaved={() => { void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey }); }} />;
}

/** The cloud providers that run a project's Cleanup before deleting a session's workspace. */
const CLEANUP_PROVIDERS = new Set([CODER_PROVIDER, FREESTYLE_PROVIDER, BOAT_PROVIDER, "docker"]);

/** Whether Cleanup runs on provider; an unresolved provider ("") is not said not to. */
function cleanupRunsOn(provider: string): boolean {
	return provider === "" || CLEANUP_PROVIDERS.has(provider);
}

type ScriptSteps = { postCreate: ScriptStepDraft[]; preRemove?: ScriptStepDraft[] };

function localSteps(commands: string[] | undefined): ScriptStepDraft[] | undefined {
	return commands?.map(parseLocalScriptStep);
}

const emptyStep = (): ScriptStepDraft => ({ command: "", folder: "", timeout: "" });

/**
 * A step whose time limit keeps the form from saving: one with a command (an
 * empty step is dropped on save) and a limit that is not 1 to 120 minutes.
 */
const stepTimeoutInvalid = (step: ScriptStepDraft) => step.command.trim() !== "" && scriptStepTimeoutMinutes(step.timeout) === null;

/**
 * A step's own time limit: a compact minutes field beside the step's other
 * controls. Empty is the default (placeholder); a value outside 1 to 120 is
 * marked invalid at once and keeps the form from saving. Its hint (the range
 * and what empty means) shows in a tooltip on hover and keyboard focus, beside
 * the field, and is the field's description.
 */
function StepTimeoutField({ id, number, value, disabled, invalid, defaultMinutes, onChange }: {
	id: string;
	number: number;
	value: string;
	disabled: boolean;
	/** The form will not save this limit (see stepTimeoutInvalid). */
	invalid: boolean;
	/** The limit an empty field means; undefined (Cleanup of a local project) is no limit at all. */
	defaultMinutes: number | undefined;
	onChange: (value: string) => void;
}) {
	const { t } = useTranslation();
	const noDefault = defaultMinutes === undefined;
	const hintId = `${id}-hint`;
	const hint = noDefault
		? t("settings.project.stepTimeoutNoLimitHint", { min: MIN_SCRIPT_STEP_TIMEOUT_MINUTES, max: MAX_SCRIPT_STEP_TIMEOUT_MINUTES })
		: t("settings.project.stepTimeoutHint", { min: MIN_SCRIPT_STEP_TIMEOUT_MINUTES, max: MAX_SCRIPT_STEP_TIMEOUT_MINUTES, default: defaultMinutes });
	// "none" in the field stands for no limit, not a number of minutes; the field
	// keeps its width so the row does not shift once a number is typed.
	const showsNoLimit = noDefault && value === "";
	return <label className="flex shrink-0 items-center gap-2 text-xs text-settings-muted" htmlFor={id}>
		<span>{t("settings.project.stepTimeoutLabel")}</span>
		<span data-field="compact" className={cn("flex h-7 w-18 items-center gap-1 rounded-(--radius-control) border border-transparent bg-input/50 px-2", invalid && "border-destructive!")}>
			<Tooltip>
				<TooltipTrigger asChild>
					<input
						aria-describedby={hintId}
						aria-invalid={invalid || undefined}
						aria-label={t("settings.project.stepTimeout", { number })}
						autoComplete="off"
						className={cn("min-w-0 flex-1 bg-transparent text-xs text-foreground tabular-nums outline-none placeholder:text-muted-foreground disabled:opacity-50", showsNoLimit ? "text-center" : "text-right")}
						disabled={disabled}
						id={id}
						inputMode="numeric"
						maxLength={3}
						onChange={(event) => onChange(event.target.value.replace(/[^0-9]/g, ""))}
						onKeyDown={(event) => {
							if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
							event.preventDefault();
							const current = scriptStepTimeoutMinutes(value) ?? (defaultMinutes ?? 0);
							const step = event.shiftKey ? 10 : 1;
							const next = event.key === "ArrowUp" ? current + step : current - step;
							onChange(String(Math.min(MAX_SCRIPT_STEP_TIMEOUT_MINUTES, Math.max(MIN_SCRIPT_STEP_TIMEOUT_MINUTES, next))));
						}}
						placeholder={noDefault ? t("settings.project.stepTimeoutNoLimitPlaceholder") : String(defaultMinutes)}
						value={value}
					/>
				</TooltipTrigger>
				{/* Beside the field: above it, it covered the end of the Scripts
				    description, and below it, the step's command. */}
				<TooltipContent side="left" className="max-w-64">{hint}</TooltipContent>
			</Tooltip>
			<span aria-hidden="true" className={cn(showsNoLimit && "hidden")}>{t("settings.project.stepTimeoutUnit")}</span>
		</span>
		<span className="sr-only" id={hintId}>{hint}</span>
	</label>;
}

/** The variables a Cloud project's Setup and Cleanup steps can use. */
const cloudScriptVariables = [
	["AO_WORKTREE_PATH", "settings.project.cloudVarFolder"],
	["AO_SESSION_ID", "settings.project.cloudVarSessionId"],
	["AO_SESSION_BRANCH", "settings.project.cloudVarBranch"],
	["AO_SESSION_KIND", "settings.project.cloudVarKind"],
	["AO_PROJECT_NAME", "settings.project.cloudVarProject"],
	["AO_REPOSITORY_URL", "settings.project.cloudVarRepository"],
] as const;

/** A quiet copy icon beside a variable name; it confirms only a copy that worked. */
function CopyVariableButton({ text, label }: { text: string; label: string }) {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1400);
		return () => clearTimeout(timer);
	}, [copied]);
	return <Tooltip>
		<TooltipTrigger asChild>
			<Button aria-label={label} onClick={() => { void aoBridge.clipboard.writeText(text).then(() => setCopied(true), () => {}); }} type="button" size="icon-xs" variant="quiet">
				{copied ? <Check aria-hidden="true" className="size-icon-xs text-success" /> : <Copy aria-hidden="true" className="size-icon-xs" />}
			</Button>
		</TooltipTrigger>
		<TooltipContent>{label}</TooltipContent>
	</Tooltip>;
}

function ScriptsEditor({ projectId, hostId, scratch, postCreate, preRemove, repositories = [], cloud, save, onSaveState, onSaved }: {
	/** The local project, for retrying its cleanup; absent for a Cloud project. */
	projectId?: string;
	hostId?: HostId;
	scratch: boolean;
	postCreate?: ScriptStepDraft[];
	preRemove?: ScriptStepDraft[];
	/** A Cloud project's additional repositories, by the folder each checks out into, which a step may run in instead of the main one. */
	repositories?: { folder: string; label: string }[];
	/** Set for a Cloud project: the hints describe its session workspace, and cleanupRuns says whether Cleanup runs on its provider. */
	cloud?: { cleanupRuns: boolean; readOnly?: boolean };
	save: (scripts: ScriptSteps) => Promise<void>;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
	onSaved: () => void;
}) {
	const { t } = useTranslation();
	const client = useQueryClient();
	const [activeTab, setActiveTab] = useState<ScriptKind>("setup");
	const [drafts, setDrafts] = useState<Record<ScriptKind, ScriptStepDraft[]>>(() => ({
		setup: postCreate?.length ? postCreate.map((step) => ({ ...step })) : [emptyStep()],
		cleanup: preRemove?.length ? preRemove.map((step) => ({ ...step })) : [emptyStep()],
	}));
	// A step keeps its folder as stored, even one that is not among the project's
	// repositories any more (it is listed by folder name), so saving never moves
	// a step into another repository on its own.
	const kept = (steps: ScriptStepDraft[]) => steps.filter((step) => step.command.trim()).map((step) => ({ command: step.command, folder: step.folder, timeout: (step.timeout ?? "").trim() }));
	const commands: ScriptSteps = {
		postCreate: kept(drafts.setup),
		...(!scratch && { preRemove: kept(drafts.cleanup) }),
	};
	// The first step whose time limit is not a whole number of minutes in range.
	const invalidTimeout = (["setup", "cleanup"] as const).flatMap((kind) => kind === "cleanup" && scratch ? [] : drafts[kind]
		.map((step, index) => ({ kind, number: index + 1, invalid: stepTimeoutInvalid(step) })))
		.find((step) => step.invalid);
	const timeoutError = invalidTimeout ? t("settings.project.stepTimeoutInvalid", {
		phase: t(invalidTimeout.kind === "setup" ? "settings.project.scriptSetup" : "settings.project.scriptCleanup"),
		number: invalidTimeout.number, min: MIN_SCRIPT_STEP_TIMEOUT_MINUTES, max: MAX_SCRIPT_STEP_TIMEOUT_MINUTES,
	}) : undefined;
	const folderOptions = (current: string) => {
		const options = [
			{ value: "", label: t("settings.project.stepMainRepository", { defaultValue: "Main repository" }) },
			...repositories.map((repo) => ({ value: repo.folder, label: repo.label })),
		];
		if (current !== "" && !repositories.some((repo) => repo.folder === current)) {
			options.push({ value: current, label: t("settings.project.stepUnknownFolder", { defaultValue: "{{folder}} (not a project repository)", folder: current }) });
		}
		return options;
	};
	const showRepositoryMenu = repositories.length > 0 || [...drafts.setup, ...drafts.cleanup].some((step) => step.folder !== "");
	const [saved, setSaved] = useState(() => JSON.stringify(commands));
	const [savedAt, setSavedAt] = useState(false);
	const saveQueued = useRef(false);
	const saving = useRef(false);
	const dirty = JSON.stringify(commands) !== saved;
	const mutation = useMutation({
		mutationFn: async (scripts: ScriptSteps) => {
			await save(scripts);
			return scripts;
		},
		onSuccess: (scripts) => { setSaved(JSON.stringify(scripts)); setSavedAt(true); onSaved(); },
	});
	const retry = useMutation({
		mutationFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/cleanup", { params: { query: { project: projectId ?? "" } } });
			if (error) throw apiErrorException(error);
			return data;
		},
		onSuccess: (result) => {
			for (const sessionId of [...result.cleaned, ...result.alreadyGone]) clearTerminateSessionState(client, sessionId, hostId);
			onSaved();
		},
	});
	useEffect(() => {
		onSaveState?.({
			// This form saves when focus leaves a field, so unsaved edits are reported
			// as dirty but never as the autosave "pending" phase, which the settings
			// sidebar shows as an endless "Saving" spinner.
			phase: mutation.isError ? "failed" : mutation.isPending ? "saving" : savedAt && !dirty ? "saved" : "idle",
			dirty,
			unsaveable: dirty && timeoutError !== undefined,
			requestPending: mutation.isPending,
			error: mutation.error instanceof Error ? mutation.error.message : undefined,
		});
	}, [dirty, mutation.error, mutation.isError, mutation.isPending, onSaveState, savedAt, timeoutError]);
	useEffect(() => {
		if (!savedAt) return;
		const timeout = window.setTimeout(() => setSavedAt(false), 1800);
		return () => window.clearTimeout(timeout);
	}, [savedAt]);
	const resetSave = mutation.reset;
	useEffect(() => {
		if (!dirty && mutation.isError) resetSave();
	}, [dirty, mutation.isError, resetSave]);
	const locked = retry.isPending || cloud?.readOnly === true;
	const submit = () => {
		if (cloud?.readOnly || timeoutError) return;
		if (saving.current) {
			saveQueued.current = true;
			return;
		}
		if (!dirty) return;
		saving.current = true;
		mutation.mutate(commands, { onSettled: () => { saving.current = false; } });
	};
	useEffect(() => {
		if (saving.current || !saveQueued.current) return;
		saveQueued.current = false;
		submit();
	});
	// Typing saves when focus leaves the field; removing a step or picking its repository saves at once.
	const updateSteps = (kind: ScriptKind, steps: ScriptStepDraft[], saveNow = false) => {
		setDrafts((current) => ({ ...current, [kind]: steps }));
		setSavedAt(false);
		if (saveNow) saveQueued.current = true;
	};
	const hint = "space-y-1 text-pretty px-(--settings-row-inset) text-xs leading-4 text-settings-muted";
	const variables = (kind: ScriptKind) => cloud ? [
		...cloudScriptVariables.map(([name, key]) => ({ name: "$" + name, description: t(key) })),
		// Each additional repository is checked out in its own folder beside the main one.
		...(repositories.length > 0 ? [{ name: "$AO_REPOS_ROOT", description: t("settings.project.cloudVarReposRoot", { defaultValue: "the folder that holds every repository's folder" }) }] : []),
	] : [
		{ name: "AO_SOURCE_TREE_PATH", description: t(`settings.project.${kind}SourcePath`) },
		{ name: "AO_WORKTREE_PATH", description: t(`settings.project.${kind}WorktreePath`) },
	];
	return <form id="project-settings-form" className="flex shrink-0 flex-col gap-3"
		onBlur={(event) => { if ((event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) && document.activeElement !== event.target) submit(); }}
		onSubmit={(event) => { event.preventDefault(); submit(); }}>
		<Tabs className="flex flex-col gap-3" value={activeTab} onValueChange={(value) => setActiveTab(value as ScriptKind)}>
			<TabsList aria-label={t("settings.project.scripts")} variant="segmented" className="shrink-0 self-start">
				<TabsTrigger value="setup">{t("settings.project.scriptSetup")}</TabsTrigger>
				<TabsTrigger value="cleanup">{t("settings.project.scriptCleanup")}</TabsTrigger>
			</TabsList>
			{(["setup", "cleanup"] as const).map((kind) => <TabsContent key={kind} value={kind}>
				{kind === "cleanup" && scratch ? <p className="px-(--settings-row-inset) text-sm text-settings-muted">{t("settings.project.cleanupScratchUnavailable")}</p> : <div className="flex flex-col gap-(--size-settings-section-inner-gap)">
					<div className={hint}>
						{cloud?.readOnly && <p role="note" className="text-settings-label">{t("settings.project.cloudScriptsAdminOnly")}</p>}
						<p>{t(cloud ? kind === "setup" ? "settings.project.cloudSetupHint" : "settings.project.cloudCleanupHint" : kind === "setup" ? scratch ? "settings.project.setupHintScratch" : "settings.project.setupHintGit" : "settings.project.cleanupHint")}</p>
					</div>
					<ProjectSettingsSection title={t(kind === "setup" ? "settings.project.scriptSetup" : "settings.project.scriptCleanup")} titleHidden grouped>
						{/* One provider for the list's time limit tooltips, so moving from one
						    field to the next shows its tooltip at once. */}
						<TooltipProvider>
							{drafts[kind].map((step, index) => <div key={index} className="settings-content-row flex flex-col gap-1.5">
								<div className="flex items-center justify-between gap-2">
									<label className="text-sm font-medium text-settings-label" htmlFor={`${kind}-step-${index}`}>{t(`settings.project.${kind}Step`, { number: index + 1 })}</label>
									<div className="flex min-w-0 items-center gap-2">
										<StepTimeoutField
											disabled={locked}
											id={`${kind}-step-${index}-timeout`}
											invalid={stepTimeoutInvalid(step)}
											defaultMinutes={kind === "setup" ? DEFAULT_SETUP_STEP_TIMEOUT_MINUTES : cloud ? DEFAULT_CLOUD_CLEANUP_STEP_TIMEOUT_MINUTES : undefined}
											number={index + 1}
											value={step.timeout ?? ""}
											onChange={(timeout) => updateSteps(kind, drafts[kind].map((item, i) => i === index ? { ...item, timeout } : item))}
										/>
										{cloud && showRepositoryMenu ? <SettingsOptionMenu
											aria-label={t("settings.project.stepRepository", { defaultValue: "Repository for step {{number}}", number: index + 1 })}
											disabled={locked}
											value={step.folder}
											options={folderOptions(step.folder)}
											triggerClassName="w-fit max-w-64"
											onChange={(folder) => updateSteps(kind, drafts[kind].map((item, i) => i === index ? { ...item, folder } : item), true)}
										/> : null}
										<Button aria-label={t(kind === "setup" ? "settings.project.removeSetupStep" : "settings.project.removeCleanupStep", { number: index + 1 })} disabled={locked} size="icon-xs" variant="destructive-ghost" onClick={() => updateSteps(kind, drafts[kind].length === 1 ? [emptyStep()] : drafts[kind].filter((_, i) => i !== index), true)} type="button"><Trash2 aria-hidden="true" /></Button>
									</div>
								</div>
								<textarea data-field="inline" className="-mx-1 resize-none rounded-sm bg-transparent px-1 py-0.5 font-mono text-xs leading-5 text-foreground outline-none field-sizing-content placeholder:text-muted-foreground focus-visible:ring-1 disabled:opacity-50" disabled={locked} id={`${kind}-step-${index}`} placeholder={t("settings.project.stepCommand")} rows={1} spellCheck={false} value={step.command} onChange={(event) => updateSteps(kind, drafts[kind].map((item, i) => i === index ? { ...item, command: event.target.value } : item))} />
							</div>)}
							{cloud && showRepositoryMenu ? <p className="px-(--settings-row-inset) py-2.5 text-xs text-settings-muted">{t("settings.project.stepRepositoryHint", { defaultValue: "Each step runs in the repository chosen for it, after every repository is checked out." })}</p> : null}
							<Button className="flex min-h-10 w-full items-center justify-start gap-3 rounded-none px-(--settings-row-inset) text-sm text-muted-foreground hover:bg-transparent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60" disabled={locked} onClick={() => updateSteps(kind, [...drafts[kind], emptyStep()])} size="none" type="button" variant="ghost"><Plus aria-hidden="true" className="size-icon-sm shrink-0" />{t(kind === "setup" ? "settings.project.addSetupStep" : "settings.project.addCleanupStep")}</Button>
						</TooltipProvider>
					</ProjectSettingsSection>
					<div className={hint}>
						<p>{t(cloud ? kind === "setup" ? "settings.project.cloudSetupShellHint" : "settings.project.cloudCleanupShellHint" : `settings.project.${kind}ShellHint`)}</p>
						{/* The page is unselectable by default; these names are meant to be copied into a step. */}
						{!scratch && <ul aria-label={t(cloud ? "settings.project.cloudVariables" : `settings.project.${kind}Paths`)} className="flex select-text flex-wrap items-center gap-x-4 gap-y-1 pt-0.5">
							{variables(kind).map(({ name, description }) => <li key={name} className="flex items-center gap-1.5">
								<code className="rounded-xs bg-secondary px-1 py-px font-mono text-caption text-foreground">{name}</code>
								{cloud ? <CopyVariableButton label={t("settings.project.copyVariable", { defaultValue: "Copy {{name}}", name })} text={name} /> : null}
								<span>{description}</span>
							</li>)}
						</ul>}
						{cloud && kind === "cleanup" && !cloud.cleanupRuns && <p role="note" className="text-settings-label">{t("settings.project.cloudCleanupUnsupported")}</p>}
					</div>
					{kind === "cleanup" && !cloud && <div className="settings-grouped-rows flex w-full flex-col">
						<SettingsRow label={t("settings.project.retryCleanup")} description={t("settings.project.cleanupRetryHint")}>
							<Button aria-label={t("settings.project.retryCleanup")} disabled={dirty || mutation.isPending || retry.isPending} onClick={() => retry.mutate()} type="button" variant="secondary" size="sm">{t("settings.project.retry")}</Button>
						</SettingsRow>
						{retry.isError && <p role="alert" className="settings-content-row text-sm text-error">{retry.error instanceof Error ? retry.error.message : t("settings.project.cleanupRetryFailed")}</p>}
						{retry.data && <div role="status" className="settings-content-row space-y-1.5">
							<p className="text-sm text-settings-label">{t("settings.project.cleanupRetryResult", { cleaned: retry.data.cleaned.length, skipped: retry.data.skipped.length })}</p>
							{retry.data.skipped.map((item) => <p key={item.sessionId} className="text-xs text-settings-muted"><span className="text-sm text-settings-label">{item.sessionId}</span>: {item.reason}</p>)}
						</div>}
					</div>}
					{!cloud && <p className={hint}>{t("settings.project.setupPlatformHint")}</p>}
				</div>}
			</TabsContent>)}
		</Tabs>
		{timeoutError ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{timeoutError}</p> : null}
		{mutation.isError && !onSaveState ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{mutation.error instanceof Error ? mutation.error.message : t("settings.project.saveFailed")}</p> : null}
	</form>;
}

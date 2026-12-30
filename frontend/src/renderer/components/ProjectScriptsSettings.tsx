import { apiErrorException } from "../lib/api-error-exception";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Plus, Trash2 } from "@/components/app-icons";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ProjectSettingsSection } from "@aoagents/product-ui";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { components } from "../../api/schema";
import { cloudProjectsQueryKey, workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { clearTerminateSessionState } from "../hooks/useTerminateSession";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import type { CloudCpProject, CloudCpProjectSetupSnapshotStatus } from "../lib/cloud-cp";
import { BOAT_PROVIDER, CODER_PROVIDER, FREESTYLE_PROVIDER, SETUP_SNAPSHOTS_FEATURE, canManageBilling, projectSandboxProvider } from "../lib/cloud-offering";
import {
	DEFAULT_CLOUD_CLEANUP_STEP_TIMEOUT_MINUTES, DEFAULT_SETUP_STEP_TIMEOUT_MINUTES, MAX_SCRIPT_STEP_TIMEOUT_MINUTES, MIN_SCRIPT_STEP_TIMEOUT_MINUTES, gitHubFullName, parseLocalScriptStep,
	parseScriptSteps, projectAdditionalRepos, repoDirName, scriptStepTimeoutMinutes, serializeLocalScriptStep, serializeScriptSteps, type ScriptStepDraft,
} from "../lib/cloud-project-repos";
import { formatRelativeTime } from "../lib/usage-format";
import { cn } from "../lib/utils";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";
import { SettingsRow } from "./settings/SettingsRow";
import { cloudProjectSettingsQueryKey } from "./CloudProjectSettingsForm";
import type { ProjectSettingsSaveState } from "./ProjectSettingsForm";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Switch } from "./ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { Textarea } from "./ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";

type Project = components["schemas"]["Project"];
type ScriptKind = "setup" | "cleanup" | "refresh";

export function ProjectScriptsSettings({ projectId, onSaveState, asOrchestrator = false }: { projectId: string; onSaveState?: (state: ProjectSettingsSaveState) => void; asOrchestrator?: boolean }) {
	const { t } = useTranslation();
	const client = useQueryClient();
	const query = useQuery({
		queryKey: ["project", projectId],
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/projects/{id}", { params: { path: { id: projectId } } });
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
		const current = await apiClient.GET("/api/v1/projects/{id}", { params: { path: { id: project.id } } });
		if (current.error) throw apiErrorException(current.error);
		if (current.data?.status !== "ok" || !current.data.project) throw new Error(t(asOrchestrator ? "settings.orchestrator.degraded" : "settings.project.degraded"));
		const latest = current.data.project as Project;
		const { error } = await apiClient.PUT("/api/v1/projects/{id}", {
			params: { path: { id: project.id } },
			body: { displayName: latest.name, config: { ...latest.config, ...scripts } },
		});
		if (error) throw apiErrorException(error);
	};
	return <ScriptsEditor key={projectId} projectId={project.id} scratch={scratch} postCreate={localSteps(project.config?.postCreate)} preRemove={localSteps(project.config?.preRemove)}
		save={save} onSaveState={onSaveState} onSaved={() => {
			void client.invalidateQueries({ queryKey: ["project", projectId] });
			void client.invalidateQueries({ queryKey: workspaceQueryKey });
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
	const offering = useCloudOffering(true, cloudOrgId);
	const { org } = useCloudOrg();
	// Setup and Cleanup run in every member's later sessions, so only owners and
	// admins change them (the control plane enforces it too). A role the
	// renderer does not know yet leaves the decision to the server.
	const readOnly = org?.id === cloudOrgId && org.role !== undefined && !canManageBilling(org);
	// The snapshot status (and its failure reason) is admin-only. Its cache key
	// is not per account, so it shows only for a role confirmed as owner/admin:
	// another account's cached answer never renders for a member.
	const statusVisible = org?.id === cloudOrgId && canManageBilling(org);
	const queryKey = cloudProjectSettingsQueryKey(baseUrl, cloudOrgId, projectId);
	const query = useQuery({
		queryKey, enabled: ready, retry: false,
		queryFn: ({ signal }) => client.getProject(cloudOrgId, projectId, { signal }).then((response) => response.project),
	});
	// The setup snapshot's state, and why its last build failed, for the owners
	// and admins who can act on it. Refreshed while the tab is open: a build
	// takes minutes. A control plane that predates it errors, and nothing shows.
	const snapshotStatus = useQuery({
		queryKey: [...queryKey, "setup-snapshot"],
		enabled: ready && statusVisible && offering.features.includes(SETUP_SNAPSHOTS_FEATURE),
		retry: false,
		refetchInterval: 60_000,
		queryFn: ({ signal }) => client.getProjectSetupSnapshot(cloudOrgId, projectId, { signal }),
	});
	if (!ready) return <p role="alert" className="px-(--settings-row-inset) text-sm text-error">{t("settings.cloudProject.signIn")}</p>;
	if (query.isLoading) return <p className="px-(--settings-row-inset) text-sm text-settings-muted">{t("settings.project.loading")}</p>;
	if (query.isError || !query.data) return <p role="alert" className="px-(--settings-row-inset) text-sm text-error">{query.error instanceof Error ? query.error.message : t("settings.project.loadFailed")}</p>;
	const project: CloudCpProject = query.data;
	// A step can run in any of the project's repositories: the main one (the
	// default) or one of the additional ones checked out beside it, named by the
	// folder it checks out into.
	const repositories = projectAdditionalRepos(project.config).map((repo) => ({ folder: repoDirName(repo.url), label: gitHubFullName(repo.url) ?? repo.url }));
	const provider = projectSandboxProvider(project.config, offering);
	// Setup snapshots are offered where the control plane has them, for projects
	// whose sessions run on Freestyle or boat (or are not pinned to a provider).
	const setupSnapshots = offering.features.includes(SETUP_SNAPSHOTS_FEATURE) && (provider === "" || provider === FREESTYLE_PROVIDER || provider === BOAT_PROVIDER);
	const save = async (steps: ScriptSteps, baseline: ScriptSteps) => {
		const setupChanged = scriptsDiffer(steps.postCreate, baseline.postCreate);
		const enableBackground = steps.setupSnapshot?.backgroundRepositories && !baseline.setupSnapshot?.backgroundRepositories;
		if ((setupChanged && baseline.setupSnapshot) || enableBackground) {
			const { project: latest } = await client.getProject(project.orgId, project.id);
			const background = latest.config?.setupSnapshot?.backgroundRepositories === true;
			const currentSetup = parseScriptSteps(latest.config?.postCreate, latest.repositoryUrl) ?? [];
			if ((setupChanged && background !== baseline.setupSnapshot?.backgroundRepositories) ||
				(enableBackground && scriptsDiffer(serializeScriptSteps(currentSetup), serializeScriptSteps(baseline.postCreate)))) {
				throw new AoError("PROJECT_SETUP_ORDER_CHANGED", t("settings.project.setupOrderChanged"));
			}
		}
		const response = await client.updateProjectSettings(project.orgId, project.id, {
			config: {
				...(setupChanged && { postCreate: serializeScriptSteps(steps.postCreate) }),
				...(scriptsDiffer(steps.preRemove, baseline.preRemove) && { preRemove: serializeScriptSteps(steps.preRemove ?? []) }),
				...(steps.setupSnapshot && { setupSnapshot: serializeSetupSnapshot(steps.setupSnapshot, baseline.setupSnapshot) }),
			},
		});
		queryClient.setQueryData(queryKey, response.project);
	};
	return <ScriptsEditor key={`${cloudOrgId}/${projectId}`} scratch={false}
		postCreate={parseScriptSteps(project.config?.postCreate, project.repositoryUrl)} preRemove={parseScriptSteps(project.config?.preRemove, project.repositoryUrl)}
		setupSnapshot={setupSnapshots ? setupSnapshotDraft(project.config?.setupSnapshot, project.repositoryUrl) : undefined}
		repositories={repositories}
		snapshotStatus={setupSnapshots && statusVisible && !snapshotStatus.isError ? snapshotStatus.data : undefined}
		cloud={{ cleanupRuns: cleanupRunsOn(provider), readOnly }}
		save={save} onSaveState={onSaveState} onSaved={() => { void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey }); }} />;
}

/** The cloud providers that run a project's Cleanup before deleting a session's workspace. */
const CLEANUP_PROVIDERS = new Set([CODER_PROVIDER, FREESTYLE_PROVIDER, BOAT_PROVIDER, "docker"]);

/** Whether Cleanup runs on provider; an unresolved provider ("") is not said not to. */
function cleanupRunsOn(provider: string): boolean {
	return provider === "" || CLEANUP_PROVIDERS.has(provider);
}

type ScriptSteps = { postCreate: ScriptStepDraft[]; preRemove?: ScriptStepDraft[]; setupSnapshot?: SetupSnapshotDraft };

type CloudSetupSnapshot = NonNullable<CloudCpProject["config"]>["setupSnapshot"];
type NamedCommandDraft = { name: string; command: string };
/** A Cloud project's setup snapshot settings (config.setupSnapshot) as the form edits them. */
type SetupSnapshotDraft = { enabled: boolean; refresh: ScriptStepDraft[]; services: NamedCommandDraft[]; commands: NamedCommandDraft[]; refreshIntervalMinutes: string; backgroundRepositories: boolean };

/** How often a used setup snapshot may be rebuilt; "" is the control plane's default (an hour). */
const SNAPSHOT_REFRESH_INTERVALS = ["", "15", "30", "120", "360", "1440"] as const;
/** A stored rebuild interval as the form edits it; "" is unset (the default). */
const storedInterval = (stored: CloudSetupSnapshot) => stored?.refreshIntervalMinutes === undefined ? "" : String(stored.refreshIntervalMinutes);

/** The rebuild intervals offered, with a stored one that is not among them kept as an option. */
function snapshotIntervalOptions(current: string): string[] {
	return (SNAPSHOT_REFRESH_INTERVALS as readonly string[]).includes(current) ? [...SNAPSHOT_REFRESH_INTERVALS] : [...SNAPSHOT_REFRESH_INTERVALS, current];
}
const NAMED_COMMAND_NAME = /^[a-z][a-z0-9-]*$/;

function setupSnapshotDraft(stored: CloudSetupSnapshot, repositoryUrl: string): SetupSnapshotDraft {
	const interval = storedInterval(stored);
	return {
		enabled: stored?.enabled !== false,
		refresh: parseScriptSteps(stored?.refresh, repositoryUrl) ?? [],
		services: (stored?.services ?? []).map(({ name, command }) => ({ name, command })),
		commands: (stored?.commands ?? []).map(({ name, command }) => ({ name, command })),
		refreshIntervalMinutes: interval,
		backgroundRepositories: stored?.backgroundRepositories === true,
	};
}

function scriptsDiffer(current: readonly unknown[] | undefined, baseline: readonly unknown[] | undefined): boolean {
	return JSON.stringify(current ?? []) !== JSON.stringify(baseline ?? []);
}

function serializeSetupSnapshot(draft: SetupSnapshotDraft, baseline: SetupSnapshotDraft | undefined): NonNullable<CloudSetupSnapshot> {
	const named = (rows: NamedCommandDraft[]) => rows.filter((row) => row.name.trim() && row.command.trim()).map((row) => ({ name: row.name.trim(), command: row.command }));
	const services = named(draft.services);
	const commands = named(draft.commands);
	return {
		...(draft.enabled !== (baseline?.enabled ?? true) && { enabled: draft.enabled }),
		...(scriptsDiffer(draft.refresh, baseline?.refresh) && { refresh: serializeScriptSteps(draft.refresh) }),
		...(scriptsDiffer(services, named(baseline?.services ?? [])) && { services }),
		...(scriptsDiffer(commands, named(baseline?.commands ?? [])) && { commands }),
		// The settings merge this object key by key: an unchanged interval is left
		// as stored, and the default is sent as its value.
		...(draft.refreshIntervalMinutes !== (baseline?.refreshIntervalMinutes ?? "") && {
			refreshIntervalMinutes: draft.refreshIntervalMinutes === "" ? 60 : Number(draft.refreshIntervalMinutes),
		}),
		// Sent only when changed, so a control plane that predates it never
		// receives a key it would refuse.
		...(draft.backgroundRepositories !== (baseline?.backgroundRepositories === true) && { backgroundRepositories: draft.backgroundRepositories }),
	};
}

/**
 * The setup snapshot's state at the top of the Snapshot tab: ready (and when it
 * was built), building, not built yet, or the last build's failure with its
 * reason and when it is tried again.
 */
function SetupSnapshotStatusRow({ status }: { status: CloudCpProjectSetupSnapshotStatus }) {
	const { t, i18n } = useTranslation();
	const now = new Date();
	const failure = status.state === "failed" ? status.failure : undefined;
	return <div className="settings-content-row space-y-1" role="status">
		<p className="text-sm font-medium text-settings-label">{t("settings.project.snapshotStatus")}</p>
		<p className="text-pretty text-xs leading-4 text-settings-muted">
			{status.state === "ready" ? status.builtAt
				? t("settings.project.snapshotStatusReadyBuilt", { when: formatRelativeTime(status.builtAt, now, i18n.language) })
				: t("settings.project.snapshotStatusReady")
				: status.state === "building" ? t("settings.project.snapshotStatusBuilding")
				: status.state === "failed" ? t("settings.project.snapshotStatusFailed", { when: failure ? formatRelativeTime(failure.failedAt, now, i18n.language) : "" })
				: t("settings.project.snapshotStatusNone")}
		</p>
		{failure && <>
			{/* The reason quotes a step's output: kept as written, and selectable to copy. */}
			<pre className="max-h-32 select-text overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-error">{failure.reason}</pre>
			<p className="text-pretty text-xs leading-4 text-settings-muted">{t("settings.project.snapshotStatusRetry", {
				time: new Intl.DateTimeFormat(i18n.language, { hour: "2-digit", minute: "2-digit" }).format(new Date(failure.retryAfter)),
			})}</p>
		</>}
	</div>;
}

/** The first named row the control plane would refuse: a name that is not lowercase letters, digits and hyphens. */
const namedCommandInvalid = (row: NamedCommandDraft) => row.command.trim() !== "" && !NAMED_COMMAND_NAME.test(row.name.trim());

function localSteps(commands: string[] | undefined): ScriptStepDraft[] | undefined {
	return commands?.map(parseLocalScriptStep);
}

const emptyStep = (): ScriptStepDraft => ({ command: "", folder: "", timeout: "" });
const refreshDrafts = (setupSnapshot: SetupSnapshotDraft | undefined): ScriptStepDraft[] => setupSnapshot?.refresh.length ? setupSnapshot.refresh.map((step) => ({ ...step })) : [emptyStep()];
const snapshotDraft = (setupSnapshot: SetupSnapshotDraft): Omit<SetupSnapshotDraft, "refresh"> => ({
	enabled: setupSnapshot.enabled, refreshIntervalMinutes: setupSnapshot.refreshIntervalMinutes, backgroundRepositories: setupSnapshot.backgroundRepositories,
	services: setupSnapshot.services.map((row) => ({ ...row })), commands: setupSnapshot.commands.map((row) => ({ ...row })),
});
/** The i18n key part of each list's step labels and buttons (settings.project.addSetupStep, ...). */
const kindKey = { setup: "Setup", cleanup: "Cleanup", refresh: "Refresh" } as const satisfies Record<ScriptKind, string>;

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

function ScriptsEditor({ projectId, scratch, postCreate, preRemove, setupSnapshot, repositories = [], snapshotStatus, cloud, save, onSaveState, onSaved }: {
	/** The local project, for retrying its cleanup; absent for a Cloud project. */
	projectId?: string;
	scratch: boolean;
	postCreate?: ScriptStepDraft[];
	preRemove?: ScriptStepDraft[];
	/** A Cloud project's setup snapshot settings, where the control plane offers them; absent hides the Snapshot tab. */
	setupSnapshot?: SetupSnapshotDraft;
	/** A Cloud project's additional repositories, by the folder each checks out into, which a step may run in instead of the main one. */
	repositories?: { folder: string; label: string }[];
	/** A Cloud project's setup snapshot state, for owners and admins; absent hides it. */
	snapshotStatus?: CloudCpProjectSetupSnapshotStatus;
	/** Set for a Cloud project: the hints describe its session workspace, and cleanupRuns says whether Cleanup runs on its provider. */
	cloud?: { cleanupRuns: boolean; readOnly?: boolean };
	/** Saves scripts; baseline is what the form opened with or last saved. */
	save: (scripts: ScriptSteps, baseline: ScriptSteps) => Promise<void>;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
	onSaved: () => void;
}) {
	const { t } = useTranslation();
	const client = useQueryClient();
	const [activeTab, setActiveTab] = useState<ScriptKind>("setup");
	const [drafts, setDrafts] = useState<Record<ScriptKind, ScriptStepDraft[]>>(() => ({
		setup: postCreate?.length ? postCreate.map((step) => ({ ...step })) : [emptyStep()],
		cleanup: preRemove?.length ? preRemove.map((step) => ({ ...step })) : [emptyStep()],
		refresh: refreshDrafts(setupSnapshot),
	}));
	const [retainedSnapshot, setSnapshot] = useState<Omit<SetupSnapshotDraft, "refresh"> | undefined>(() => setupSnapshot && snapshotDraft(setupSnapshot));
	const snapshot = setupSnapshot && retainedSnapshot;
	// A step keeps its folder as stored, even one that is not among the project's
	// repositories any more (it is listed by folder name), so saving never moves
	// a step into another repository on its own.
	const kept = (steps: ScriptStepDraft[]) => steps.filter((step) => step.command.trim()).map((step) => ({ command: step.command, folder: step.folder, timeout: (step.timeout ?? "").trim() }));
	const commands: ScriptSteps = {
		postCreate: kept(drafts.setup),
		...(!scratch && { preRemove: kept(drafts.cleanup) }),
		...(snapshot && { setupSnapshot: {
			...snapshot, refresh: kept(drafts.refresh),
			services: snapshot.services.filter((row) => row.command.trim()),
			commands: snapshot.commands.filter((row) => row.command.trim()),
		} }),
	};
	// The first step whose time limit is not a whole number of minutes in range.
	const invalidTimeout = (["setup", "cleanup", "refresh"] as const).flatMap((kind) => (kind === "cleanup" && scratch) || (kind === "refresh" && !snapshot) ? [] : drafts[kind]
		.map((step, index) => ({ kind, number: index + 1, invalid: stepTimeoutInvalid(step) })))
		.find((step) => step.invalid);
	const timeoutError = invalidTimeout ? t("settings.project.stepTimeoutInvalid", {
		phase: t(invalidTimeout.kind === "setup" ? "settings.project.scriptSetup" : invalidTimeout.kind === "refresh" ? "settings.project.snapshotRefresh" : "settings.project.scriptCleanup"),
		number: invalidTimeout.number, min: MIN_SCRIPT_STEP_TIMEOUT_MINUTES, max: MAX_SCRIPT_STEP_TIMEOUT_MINUTES,
	}) : undefined;
	const invalidName = snapshot && [...snapshot.services, ...snapshot.commands].some(namedCommandInvalid)
		? t("settings.project.snapshotNameInvalid") : undefined;
	const formError = timeoutError ?? invalidName;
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
	const showRepositoryMenu = repositories.length > 0 || [...drafts.setup, ...drafts.cleanup, ...(snapshot ? drafts.refresh : [])].some((step) => step.folder !== "");
	const [saved, setSaved] = useState(() => JSON.stringify(commands));
	// The offering that makes snapshots available can arrive after the editor
	// mounts; its settings then join the form (and what counts as saved) once,
	// leaving every edit made so far in place.
	if (setupSnapshot && !snapshot) {
		const added = snapshotDraft(setupSnapshot);
		const refresh = refreshDrafts(setupSnapshot);
		setSnapshot(added);
		setDrafts((current) => ({ ...current, refresh }));
		setSaved((current) => JSON.stringify({ ...JSON.parse(current) as ScriptSteps, setupSnapshot: { ...added, refresh: kept(refresh) } }));
	}
	const [savedAt, setSavedAt] = useState(false);
	const saveQueued = useRef(false);
	const saving = useRef(false);
	const baseline = JSON.parse(saved) as ScriptSteps;
	const dirty = JSON.stringify(commands) !== JSON.stringify(snapshot ? baseline : { ...baseline, setupSnapshot: undefined });
	const mutation = useMutation({
		mutationFn: async (scripts: ScriptSteps) => {
			await save(scripts, JSON.parse(saved) as ScriptSteps);
			return scripts;
		},
		onSuccess: (scripts) => {
			// Snapshot settings that joined the form while this save was on its way
			// stay saved: the save did not send them.
			setSaved((current) => {
				const before = JSON.parse(current) as ScriptSteps;
				return JSON.stringify(!scripts.setupSnapshot && before.setupSnapshot ? { ...scripts, setupSnapshot: before.setupSnapshot } : scripts);
			});
			setSavedAt(true);
			onSaved();
		},
	});
	const retry = useMutation({
		mutationFn: async () => {
			const { data, error } = await apiClient.POST("/api/v1/sessions/cleanup", { params: { query: { project: projectId ?? "" } } });
			if (error) throw apiErrorException(error);
			return data;
		},
		onSuccess: (result) => {
			for (const sessionId of [...result.cleaned, ...result.alreadyGone]) clearTerminateSessionState(client, sessionId);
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
			unsaveable: dirty && formError !== undefined,
			requestPending: mutation.isPending,
			error: mutation.error instanceof Error ? mutation.error.message : undefined,
		});
	}, [dirty, mutation.error, mutation.isError, mutation.isPending, onSaveState, savedAt, formError]);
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
	// Snapshot settings are sent only when they were edited here, so saving
	// Setup or Cleanup never writes back snapshot settings another admin
	// changed since this form opened.
	const submitted = (): ScriptSteps => {
		const before = JSON.parse(saved) as ScriptSteps;
		return commands.setupSnapshot && JSON.stringify(commands.setupSnapshot) === JSON.stringify(before.setupSnapshot)
			? { postCreate: commands.postCreate, ...(commands.preRemove && { preRemove: commands.preRemove }) }
			: commands;
	};
	const submit = () => {
		if (cloud?.readOnly || formError) return;
		if (saving.current) {
			saveQueued.current = true;
			return;
		}
		if (!dirty) return;
		saving.current = true;
		mutation.mutate(submitted(), { onSettled: () => { saving.current = false; } });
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
	const updateSnapshot = (change: Partial<Omit<SetupSnapshotDraft, "refresh">>, saveNow = false) => {
		setSnapshot((current) => current && { ...current, ...change });
		setSavedAt(false);
		if (saveNow) saveQueued.current = true;
	};
	const stepList = (kind: ScriptKind) => <TooltipProvider>
		{drafts[kind].map((step, index) => <div key={index} className="settings-content-row flex flex-col gap-1.5">
			<div className="flex items-center justify-between gap-2">
				<label className="text-sm font-medium text-settings-label" htmlFor={`${kind}-step-${index}`}>{t(`settings.project.${kind}Step`, { number: index + 1 })}</label>
				<div className="flex min-w-0 items-center gap-2">
					<StepTimeoutField
						disabled={locked}
						id={`${kind}-step-${index}-timeout`}
						invalid={stepTimeoutInvalid(step)}
						defaultMinutes={kind !== "cleanup" ? DEFAULT_SETUP_STEP_TIMEOUT_MINUTES : cloud ? DEFAULT_CLOUD_CLEANUP_STEP_TIMEOUT_MINUTES : undefined}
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
					<Button aria-label={t(`settings.project.remove${kindKey[kind]}Step`, { number: index + 1 })} disabled={locked} size="icon-xs" variant="destructive-ghost" onClick={() => updateSteps(kind, drafts[kind].length === 1 ? [emptyStep()] : drafts[kind].filter((_, i) => i !== index), true)} type="button"><Trash2 aria-hidden="true" /></Button>
				</div>
			</div>
			<textarea data-field="inline" className="-mx-1 resize-none rounded-sm bg-transparent px-1 py-0.5 font-mono text-xs leading-5 text-foreground outline-none field-sizing-content placeholder:text-muted-foreground focus-visible:ring-1 disabled:opacity-50" disabled={locked} id={`${kind}-step-${index}`} placeholder={t("settings.project.stepCommand")} rows={1} spellCheck={false} value={step.command} onChange={(event) => updateSteps(kind, drafts[kind].map((item, i) => i === index ? { ...item, command: event.target.value } : item))} />
		</div>)}
		{cloud && showRepositoryMenu ? <p className="px-(--settings-row-inset) py-2.5 text-xs text-settings-muted">{snapshot?.backgroundRepositories && kind === "setup" ? t("settings.project.stepRepositoryBackgroundHint") : t("settings.project.stepRepositoryHint", { defaultValue: "Each step runs in the repository chosen for it, after every repository is checked out." })}</p> : null}
		<Button className="w-full justify-start gap-3 px-(--settings-row-inset)" disabled={locked} onClick={() => updateSteps(kind, [...drafts[kind], emptyStep()])} type="button" variant="quiet"><Plus aria-hidden="true" className="size-icon-sm shrink-0" />{t(`settings.project.add${kindKey[kind]}Step`)}</Button>
	</TooltipProvider>;
	const namedList = (list: "services" | "commands") => snapshot && <div className="space-y-2">
		{snapshot[list].map((row, index) => <div key={index} className="flex items-start gap-2">
			<Input aria-invalid={namedCommandInvalid(row) || undefined} aria-label={t("settings.project.snapshotNamedName", { number: index + 1 })} autoComplete="off" className="w-36" disabled={locked} maxLength={40}
				placeholder={t(list === "services" ? "settings.project.snapshotServiceNamePlaceholder" : "settings.project.snapshotCommandNamePlaceholder")} spellCheck={false} value={row.name}
				onChange={(event) => updateSnapshot({ [list]: snapshot[list].map((item, i) => i === index ? { ...item, name: event.target.value } : item) })} />
			{/* A command may span lines, so it is a field that grows with them. */}
			<Textarea aria-label={t("settings.project.snapshotNamedCommand", { number: index + 1 })} autoComplete="off" className="field-sizing-content max-h-40 min-h-control-form flex-1 resize-none" disabled={locked} maxLength={4096} rows={1}
				placeholder={t(list === "services" ? "settings.project.snapshotServiceCommandPlaceholder" : "settings.project.snapshotCommandCommandPlaceholder")} spellCheck={false} value={row.command}
				onChange={(event) => updateSnapshot({ [list]: snapshot[list].map((item, i) => i === index ? { ...item, command: event.target.value } : item) })} />
			<Button aria-label={t("settings.project.snapshotNamedRemove", { number: index + 1 })} className="mt-1.5" disabled={locked} size="icon-xs" variant="destructive-ghost" type="button"
				onClick={() => updateSnapshot({ [list]: snapshot[list].filter((_, i) => i !== index) }, true)}><Trash2 aria-hidden="true" /></Button>
		</div>)}
		<Button className="self-start" disabled={locked || snapshot[list].length >= (list === "services" ? 10 : 20)} onClick={() => updateSnapshot({ [list]: [...snapshot[list], { name: "", command: "" }] })} size="sm" type="button" variant="quiet">
			<Plus aria-hidden="true" />{t(list === "services" ? "settings.project.snapshotAddService" : "settings.project.snapshotAddCommand")}
		</Button>
	</div>;
	const hint = "space-y-1 text-pretty px-(--settings-row-inset) text-xs leading-4 text-settings-muted";
	const variables = (kind: "setup" | "cleanup") => cloud ? [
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
		<Tabs className="flex flex-col gap-3" value={activeTab === "refresh" && !snapshot ? "setup" : activeTab} onValueChange={(value) => setActiveTab(value as ScriptKind)}>
			<TabsList aria-label={t("settings.project.scripts")} variant="segmented" className="shrink-0 self-start">
				<TabsTrigger value="setup">{t("settings.project.scriptSetup")}</TabsTrigger>
				<TabsTrigger value="cleanup">{t("settings.project.scriptCleanup")}</TabsTrigger>
				{snapshot && <TabsTrigger value="refresh">{t("settings.project.snapshotTab")}</TabsTrigger>}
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
						{stepList(kind)}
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
			{snapshot && <TabsContent value="refresh">
				<ProjectSettingsSection title={t("settings.project.snapshotTab")} titleHidden grouped>
					{snapshotStatus && <SetupSnapshotStatusRow status={snapshotStatus} />}
					<div className="settings-content-row flex items-center justify-between gap-4">
						<div className="min-w-0 space-y-1">
							<label className="text-sm font-medium text-settings-label" htmlFor="setup-snapshot-enabled">{t("settings.project.snapshotEnabled")}</label>
							<p className="text-pretty text-xs leading-4 text-settings-muted">{t("settings.project.snapshotEnabledHint")}</p>
						</div>
						<Switch checked={snapshot.enabled} disabled={locked} id="setup-snapshot-enabled" onCheckedChange={(enabled) => updateSnapshot({ enabled }, true)} />
					</div>
					{/* Additional repositories only: with none, there is nothing to prepare later. */}
					{(repositories.length > 0 || snapshot.backgroundRepositories) && <div className="settings-content-row flex items-center justify-between gap-4">
						<div className="min-w-0 space-y-1">
							<label className="text-sm font-medium text-settings-label" htmlFor="setup-snapshot-background-repositories">{t("settings.project.snapshotBackgroundRepositories")}</label>
							<p className="text-pretty text-xs leading-4 text-settings-muted">{t("settings.project.snapshotBackgroundRepositoriesHint")}</p>
						</div>
						<Switch checked={snapshot.backgroundRepositories} disabled={locked} id="setup-snapshot-background-repositories" onCheckedChange={(backgroundRepositories) => updateSnapshot({ backgroundRepositories }, true)} />
					</div>}
					<div className="settings-content-row flex items-center justify-between gap-4">
						<div className="min-w-0 space-y-1">
							<p className="text-sm font-medium text-settings-label">{t("settings.project.snapshotInterval")}</p>
							<p className="text-pretty text-xs leading-4 text-settings-muted">{t("settings.project.snapshotIntervalHint")}</p>
						</div>
						<SettingsOptionMenu
							aria-label={t("settings.project.snapshotInterval")}
							disabled={locked || !snapshot.enabled}
							value={snapshot.refreshIntervalMinutes}
							options={snapshotIntervalOptions(snapshot.refreshIntervalMinutes).map((value) => ({
									value, label: (SNAPSHOT_REFRESH_INTERVALS as readonly string[]).includes(value)
										? t(`settings.project.snapshotInterval${value === "" ? "Default" : value as Exclude<typeof SNAPSHOT_REFRESH_INTERVALS[number], "">}`)
										: t("settings.project.snapshotIntervalMinutes", { count: Number(value) }),
								}))}
							triggerClassName="w-fit"
							onChange={(refreshIntervalMinutes) => updateSnapshot({ refreshIntervalMinutes }, true)}
						/>
					</div>
					<div className="settings-content-row flex flex-col gap-3">
						<div className="space-y-1">
							<p className="text-sm font-medium text-settings-label">{t("settings.project.snapshotRefresh")}</p>
							<p className="text-pretty text-xs leading-4 text-settings-muted">{t("settings.project.snapshotRefreshHint")}</p>
						</div>
					</div>
					{stepList("refresh")}
					<div className="settings-content-row flex flex-col gap-3">
						<div className="space-y-1">
							<p className="text-sm font-medium text-settings-label">{t("settings.project.snapshotServices")}</p>
							<p className="text-pretty text-xs leading-4 text-settings-muted">{t("settings.project.snapshotServicesHint")}</p>
						</div>
						{namedList("services")}
					</div>
					<div className="settings-content-row flex flex-col gap-3">
						<div className="space-y-1">
							<p className="text-sm font-medium text-settings-label">{t("settings.project.snapshotCommands")}</p>
							<p className="text-pretty text-xs leading-4 text-settings-muted">{t("settings.project.snapshotCommandsHint")}</p>
						</div>
						{namedList("commands")}
					</div>
				</ProjectSettingsSection>
			</TabsContent>}
		</Tabs>
		{formError ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{formError}</p> : null}
		{mutation.isError && !onSaveState ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{mutation.error instanceof Error ? mutation.error.message : t("settings.project.saveFailed")}</p> : null}
	</form>;
}

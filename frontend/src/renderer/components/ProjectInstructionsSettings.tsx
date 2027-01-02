import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { components } from "../../api/schema";
import { useConnectedHosts } from "../hooks/useHostConnection";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { apiClient, apiErrorCode } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForHost } from "../lib/host-clients";
import { MAX_PROJECT_RULES_BYTES, utf8Bytes } from "../lib/cloud-project-repos";
import { LOCAL_HOST, refKey } from "../lib/hosts";
import { markApiError } from "../lib/reported-errors";
import type { ProjectSettingsSaveState } from "./ProjectSettingsForm";
import { AutosaveTextField } from "./settings/AutosaveTextField";
import { Button } from "./ui/button";

type Project = components["schemas"]["Project"];
type InstructionsInput = components["schemas"]["SetProjectInstructionsInput"];

export type InstructionsDraft = {
	agentRules: string;
	orchestratorRules: string;
	/** Absent where the project cannot hold reviewer instructions. */
	reviewerRules?: string;
};

function draftFromProject(project: Project): InstructionsDraft {
	return {
		agentRules: project.config?.agentRules ?? "",
		orchestratorRules: project.config?.orchestratorRules ?? "",
		...(project.kind === "scratch" ? {} : { reviewerRules: project.config?.reviewerRules ?? "" }),
	};
}

function normalizeDraft(values: InstructionsDraft): InstructionsDraft {
	return {
		agentRules: values.agentRules.trim() === "" ? "" : values.agentRules,
		orchestratorRules: values.orchestratorRules.trim() === "" ? "" : values.orchestratorRules,
		...(values.reviewerRules === undefined ? {} : { reviewerRules: values.reviewerRules.trim() === "" ? "" : values.reviewerRules }),
	};
}

function draftsEqual(a: InstructionsDraft, b: InstructionsDraft): boolean {
	return a.agentRules === b.agentRules && a.orchestratorRules === b.orchestratorRules && a.reviewerRules === b.reviewerRules;
}

function useSaveProjectInstructions(projectId: string, hostId?: string) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const connected = useConnectedHosts();
	const queryKey = hostId ? ["project", hostId, projectId] : ["project", projectId];
	const save = async (project: Project, body: InstructionsInput): Promise<Project> => {
		if (hostId && !connected.includes(hostId)) {
			const offline = new AoError("HOST_OFFLINE", t("remote.hostOffline"));
			markApiError(offline);
			throw offline;
		}
		const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).PATCH("/api/v1/projects/{id}/instructions", {
			params: { path: { id: project.id } },
			body,
		});
		if (hostId && apiErrorCode(error) === "ROUTE_NOT_FOUND") throw new AoError("PROJECT_INSTRUCTIONS_UNSUPPORTED", t("settings.project.instructionsHostTooOld"), { cause: error });
		// An older host's strict decoder refuses the field it does not know.
		if (hostId && body.reviewerRules !== undefined && apiErrorCode(error) === "INVALID_JSON") throw new AoError("PROJECT_INSTRUCTIONS_UNSUPPORTED", t("settings.project.reviewerInstructionsHostTooOld"), { cause: error });
		if (error) throw apiErrorException(error);
		const nextProject: Project = data?.project ?? {
			...project,
			config: {
				...project.config,
				...(body.agentRules !== undefined ? { agentRules: body.agentRules || undefined } : {}),
				...(body.orchestratorRules !== undefined ? { orchestratorRules: body.orchestratorRules || undefined } : {}),
				...(body.reviewerRules !== undefined ? { reviewerRules: body.reviewerRules || undefined } : {}),
			},
		};
		await queryClient.cancelQueries({ queryKey, exact: true });
		queryClient.setQueryData(queryKey, nextProject);
		return nextProject;
	};
	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey });
		void queryClient.invalidateQueries({ queryKey: hostId ? ["project-config", hostId, projectId] : ["project-config", projectId] });
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
	};
	return { save, refresh };
}

type RulesField = "agentRules" | "orchestratorRules" | "reviewerRules";
const RULES_FIELD_IDS: Record<RulesField, string> = { agentRules: "projectAgentRules", orchestratorRules: "projectOrchestratorRules", reviewerRules: "projectReviewerRules" };

/** One of an orchestrator's standing instructions: its own on General, its workers' and reviewer's in their cards on Agents. */
export function OrchestratorInstructionsField({ field, draftKey, value, save, validate, readOnlyMessage }: {
	field: RulesField;
	draftKey: string;
	value: string;
	save: (body: { [key in RulesField]?: string }) => Promise<string>;
	validate?: (text: string) => string | undefined;
	readOnlyMessage?: string;
}) {
	const { t } = useTranslation();
	const own = field === "orchestratorRules";
	return <AutosaveTextField
		id={RULES_FIELD_IDS[field]}
		draftKey={`${draftKey}/${field}`}
		label={t(own ? "settings.orchestrator.yourInstructions" : field === "agentRules" ? "settings.project.instructions" : "settings.project.reviewerInstructions")}
		hint={own ? t("settings.orchestrator.yourInstructionsHint") : undefined}
		placeholder={t(own ? "settings.project.orchestratorInstructionsPlaceholder" : field === "agentRules" ? "settings.orchestrator.workerInstructionsPlaceholder" : "settings.project.reviewerInstructionsPlaceholder")}
		value={value}
		normalize={(text) => text.trim() === "" ? "" : text}
		validate={validate}
		save={(text) => save({ [field]: text })}
		readOnlyMessage={readOnlyMessage}
		inCard={!own}
	/>;
}

/** The same field for an orchestrator on this computer or a remote host. */
export function LocalOrchestratorInstructions({ field, project, hostId }: { field: RulesField; project: Project; hostId?: string }) {
	const { t } = useTranslation();
	const { save, refresh } = useSaveProjectInstructions(project.id, hostId);
	return <OrchestratorInstructionsField
		field={field}
		draftKey={refKey({ host: hostId ?? LOCAL_HOST, id: project.id })}
		value={project.config?.[field] ?? ""}
		validate={field === "reviewerRules" ? (text) => utf8Bytes(text) > MAX_PROJECT_RULES_BYTES ? t("settings.cloudProject.instructionsTooLong") : undefined : undefined}
		save={async (body) => {
			const updated = await save(project, body);
			refresh();
			return updated.config?.[field] ?? "";
		}}
	/>;
}

/**
 * A local or remote host project's standing instructions: text added to every worker's prompt
 * (agentRules), to the orchestrator's (orchestratorRules) and to the reviewer's (reviewerRules).
 */
export function ProjectInstructionsSettings({ projectId, hostId, onSaveState, asOrchestrator = false }: {
	projectId: string;
	/** Installation ID of the self-hosted daemon that owns this project. */
	hostId?: string;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
	/** Orchestrator V2: loading and errors name the orchestrator. */
	asOrchestrator?: boolean;
}) {
	const { t } = useTranslation();
	const connected = useConnectedHosts();
	const hostConnected = !hostId || connected.includes(hostId);
	const queryKey = hostId ? ["project", hostId, projectId] : ["project", projectId];
	const query = useQuery({
		queryKey,
		enabled: hostConnected,
		queryFn: async () => {
			const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).GET("/api/v1/projects/{id}", { params: { path: { id: projectId } } });
			if (error) throw apiErrorException(error);
			if (data?.status !== "ok") throw new AoError("PROJECT_INSTRUCTIONS_UNAVAILABLE", t(asOrchestrator ? "settings.orchestrator.degraded" : "settings.project.degraded"));
			return data.project as Project;
		},
	});
	const { save: saveInstructions, refresh } = useSaveProjectInstructions(projectId, hostId);
	if (query.isLoading && !query.data) return <p className="px-(--settings-row-inset) text-sm text-settings-muted">{t(asOrchestrator ? "settings.orchestrator.loading" : "settings.project.loading")}</p>;
	const loadError = !hostConnected ? t("remote.hostOffline") : query.error instanceof Error ? query.error.message : t(asOrchestrator ? "settings.orchestrator.loadFailed" : "settings.project.loadFailed");
	const retryLoad = hostConnected ? () => void query.refetch() : undefined;
	if (!query.data) {
		return <div className="flex flex-col items-start gap-3 px-(--settings-row-inset)">
			<p role="alert" className="text-sm text-error">{loadError}</p>
			{retryLoad ? <Button type="button" variant="quiet" size="sm" onClick={retryLoad}>{t("settings.project.retry")}</Button> : null}
		</div>;
	}
	const project = query.data;
	const refreshError = !hostConnected || query.isError ? loadError : undefined;
	const save = async (values: InstructionsDraft, baseline: InstructionsDraft) => {
		const body: InstructionsInput = {};
		if (values.agentRules !== baseline.agentRules) {
			body.agentRules = values.agentRules;
		}
		if (values.orchestratorRules !== baseline.orchestratorRules) {
			body.orchestratorRules = values.orchestratorRules;
		}
		let updated = project;
		if (body.agentRules !== undefined || body.orchestratorRules !== undefined) updated = await saveInstructions(updated, body);
		// On its own, so an older host that refuses it still saves the other two.
		if (values.reviewerRules !== baseline.reviewerRules) updated = await saveInstructions(updated, { reviewerRules: values.reviewerRules });
		return updated === project ? baseline : draftFromProject(updated);
	};
	return <InstructionsEditor
		key={refKey({ host: hostId ?? LOCAL_HOST, id: projectId })}
		initial={draftFromProject(project)}
		persist={save}
		refreshError={refreshError}
		onRetryRefresh={retryLoad}
		onSaveState={onSaveState}
		onSaved={refresh}
		validate={(value, field) => field === "reviewerRules" && utf8Bytes(value) > MAX_PROJECT_RULES_BYTES ? t("settings.cloudProject.instructionsTooLong") : undefined}
	/>;
}

export function InstructionsField({ label, htmlFor, hint, asField, children }: { label: string; htmlFor: string; hint?: ReactNode; asField?: boolean; children: ReactNode }) {
	return <section className="flex flex-col gap-(--size-settings-section-inner-gap)">
		<div className="flex flex-col gap-1 px-(--settings-row-inset)">
			<label className="text-sm font-medium leading-5 text-foreground" htmlFor={htmlFor}>{label}</label>
			{hint ? <div className="text-pretty text-control leading-4 text-settings-muted">{hint}</div> : null}
		</div>
		{asField
			? <div className="settings-grouped-rows focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/55">{children}</div>
			: <div className="settings-grouped-rows"><div className="settings-content-row">{children}</div></div>}
	</section>;
}

export function InstructionsEditor({ initial, persist, refreshError, onRetryRefresh, onSaveState, onSaved, readOnlyMessage, validate }: {
	initial: InstructionsDraft;
	persist: (values: InstructionsDraft, baseline: InstructionsDraft) => Promise<InstructionsDraft>;
	refreshError?: string;
	onRetryRefresh?: () => void;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
	onSaved: () => void;
	readOnlyMessage?: string;
	validate?: (value: string, field: RulesField) => string | undefined;
}) {
	const { t } = useTranslation();
	const [draft, setDraft] = useState<InstructionsDraft>(initial);
	const [saved, setSaved] = useState<InstructionsDraft>(initial);
	const [savedAt, setSavedAt] = useState(false);
	const upstream = useRef<InstructionsDraft>(initial);
	const saveQueued = useRef(false);
	const saving = useRef(false);

	const dirty = !draftsEqual(normalizeDraft(draft), normalizeDraft(saved));
	const errors = { agentRules: validate?.(draft.agentRules, "agentRules"), orchestratorRules: validate?.(draft.orchestratorRules, "orchestratorRules"), reviewerRules: validate?.(draft.reviewerRules ?? "", "reviewerRules") };
	const invalid = Boolean(errors.agentRules || errors.orchestratorRules || errors.reviewerRules);

	const mutation = useMutation({
		mutationFn: ({ values, baseline }: { values: InstructionsDraft; baseline: InstructionsDraft }) => persist(normalizeDraft(values), normalizeDraft(baseline)),
		onSuccess: (nextSaved, { values: submitted }) => {
			upstream.current = nextSaved;
			setSaved(nextSaved);
			setDraft((current) => ({
				agentRules: current.agentRules === submitted.agentRules ? nextSaved.agentRules : current.agentRules,
				orchestratorRules: current.orchestratorRules === submitted.orchestratorRules ? nextSaved.orchestratorRules : current.orchestratorRules,
				reviewerRules: current.reviewerRules === submitted.reviewerRules ? nextSaved.reviewerRules : current.reviewerRules,
			}));
			setSavedAt(true);
			onSaved();
		},
	});

	// Sync fresher server data once the form is clean, without consuming deferred updates while editing.
	useEffect(() => {
		if (dirty || mutation.isPending) return;
		if (draftsEqual(upstream.current, initial)) return;
		upstream.current = initial;
		setSaved(initial);
		setDraft(initial);
	}, [dirty, initial, mutation.isPending]);

	useEffect(() => {
		onSaveState?.({
			phase: mutation.isPending ? "saving" : mutation.isError ? "failed" : savedAt && !dirty ? "saved" : "idle",
			dirty,
			unsaveable: dirty && (invalid || Boolean(readOnlyMessage)),
			requestPending: mutation.isPending,
			error: mutation.error instanceof Error ? mutation.error.message : undefined,
		});
	}, [dirty, invalid, mutation.error, mutation.isError, mutation.isPending, onSaveState, readOnlyMessage, savedAt]);

	useEffect(() => () => onSaveState?.({ phase: "idle" }), [onSaveState]);

	const update = <K extends keyof InstructionsDraft>(key: K, value: InstructionsDraft[K]) => {
		setDraft((current) => ({ ...current, [key]: value }));
		setSavedAt(false);
		if (mutation.isError) mutation.reset();
	};

	const submit = () => {
		if (readOnlyMessage || invalid) return;
		if (saving.current) {
			saveQueued.current = true;
			return;
		}
		if (!dirty) return;
		saving.current = true;
		mutation.mutate({ values: draft, baseline: saved }, { onSettled: () => { saving.current = false; } });
	};
	useEffect(() => {
		if (saving.current || !saveQueued.current) return;
		saveQueued.current = false;
		submit();
	});
	useEffect(() => {
		if (!savedAt) return;
		const timeout = window.setTimeout(() => setSavedAt(false), 1800);
		return () => window.clearTimeout(timeout);
	}, [savedAt]);

	return <form id="project-settings-form" className="flex shrink-0 flex-col gap-(--size-settings-section-gap)" onSubmit={(event) => { event.preventDefault(); submit(); }}>
		{readOnlyMessage ? <p role="note" className="text-xs text-settings-label">{readOnlyMessage}</p> : null}
		{refreshError ? (
			<div className="flex items-center justify-between gap-3 rounded-lg border border-error/30 bg-error/5 px-3 py-2 text-xs text-error" role="alert">
				<span>{refreshError}</span>
				{onRetryRefresh ? <Button type="button" variant="quiet" size="sm" onClick={onRetryRefresh}>{t("settings.project.retry")}</Button> : null}
			</div>
		) : null}
		{([
			["agentRules", "worker"],
			["orchestratorRules", "orchestrator"],
			["reviewerRules", "reviewer"],
		] as const).filter(([field]) => draft[field] !== undefined).map(([field, role]) => <InstructionsField key={field}
			asField
			htmlFor={RULES_FIELD_IDS[field]}
			label={t(`settings.project.${role}Instructions`)}
			hint={<><p>{t(`settings.project.${role}InstructionsHint`)}</p>{errors[field] ? <p role="alert" className="text-error">{errors[field]}</p> : null}</>}
		>
			<textarea
				id={RULES_FIELD_IDS[field]}
				className="block max-h-80 min-h-36 w-full resize-none bg-transparent px-(--settings-row-inset) py-3 text-sm text-foreground outline-none field-sizing-content placeholder:text-muted-foreground disabled:opacity-50"
				disabled={Boolean(readOnlyMessage)}
				placeholder={t(`settings.project.${role}InstructionsPlaceholder`)}
				value={draft[field]}
				onChange={(event) => update(field, event.target.value)}
				onBlur={(event) => { if (document.activeElement !== event.target) submit(); }}
			/>
		</InstructionsField>)}
		{mutation.isError && !onSaveState ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{mutation.error instanceof Error ? mutation.error.message : t("settings.project.saveFailed")}</p> : null}
	</form>;
}

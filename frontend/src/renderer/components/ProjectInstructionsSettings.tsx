import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { components } from "../../api/schema";
import { workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import type { ProjectSettingsSaveState } from "./ProjectSettingsForm";
import { SettingsSaveFooter } from "./settings/SettingsSaveFooter";
import { Button } from "./ui/button";

type Project = components["schemas"]["Project"];

export type InstructionsDraft = {
	agentRules: string;
	orchestratorRules: string;
};

function draftFromProject(project: Project): InstructionsDraft {
	return {
		agentRules: project.config?.agentRules ?? "",
		orchestratorRules: project.config?.orchestratorRules ?? "",
	};
}

function normalizeDraft(values: InstructionsDraft): InstructionsDraft {
	return {
		agentRules: values.agentRules.trim() === "" ? "" : values.agentRules,
		orchestratorRules: values.orchestratorRules.trim() === "" ? "" : values.orchestratorRules,
	};
}

function draftsEqual(a: InstructionsDraft, b: InstructionsDraft): boolean {
	return a.agentRules === b.agentRules && a.orchestratorRules === b.orchestratorRules;
}

/**
 * A local project's standing instructions: text added to every worker's prompt
 * (agentRules) and to the orchestrator's prompt (orchestratorRules).
 */
export function ProjectInstructionsSettings({ projectId, onSaveState, asOrchestrator = false }: {
	projectId: string;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
	/** Orchestrator V2: loading and errors name the orchestrator. */
	asOrchestrator?: boolean;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: ["project", projectId],
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/projects/{id}", { params: { path: { id: projectId } } });
			if (error) throw apiErrorException(error);
			if (data?.status !== "ok") throw new AoError("PROJECT_INSTRUCTIONS_UNAVAILABLE", t(asOrchestrator ? "settings.orchestrator.degraded" : "settings.project.degraded"));
			return data.project as Project;
		},
	});
	if (query.isLoading && !query.data) return <p className="px-(--settings-row-inset) text-sm text-settings-muted">{t(asOrchestrator ? "settings.orchestrator.loading" : "settings.project.loading")}</p>;
	if (!query.data) {
		return <div className="flex flex-col items-start gap-3 px-(--settings-row-inset)">
			<p role="alert" className="text-sm text-error">{query.error instanceof Error ? query.error.message : t(asOrchestrator ? "settings.orchestrator.loadFailed" : "settings.project.loadFailed")}</p>
			<Button type="button" variant="quiet" size="sm" onClick={() => void query.refetch()}>{t("settings.project.retry")}</Button>
		</div>;
	}
	const project = query.data;
	const refreshError = query.isError ? (query.error instanceof Error ? query.error.message : t(asOrchestrator ? "settings.orchestrator.loadFailed" : "settings.project.loadFailed")) : undefined;
	const save = async (values: InstructionsDraft, baseline: InstructionsDraft) => {
		const normalized = normalizeDraft(values);
		const normalizedBaseline = normalizeDraft(baseline);
		const body: components["schemas"]["SetProjectInstructionsInput"] = {};
		if (normalized.agentRules !== normalizedBaseline.agentRules) {
			body.agentRules = normalized.agentRules;
		}
		if (normalized.orchestratorRules !== normalizedBaseline.orchestratorRules) {
			body.orchestratorRules = normalized.orchestratorRules;
		}
		if (body.agentRules === undefined && body.orchestratorRules === undefined) {
			return normalizedBaseline;
		}
		const { data, error } = await apiClient.PATCH("/api/v1/projects/{id}/instructions", {
			params: { path: { id: project.id } },
			body,
		});
		if (error) throw apiErrorException(error);
		const nextProject: Project = data?.project ?? {
			...project,
			config: {
				...project.config,
				...(body.agentRules !== undefined ? { agentRules: body.agentRules || undefined } : {}),
				...(body.orchestratorRules !== undefined ? { orchestratorRules: body.orchestratorRules || undefined } : {}),
			},
		};
		await queryClient.cancelQueries({ queryKey: ["project", projectId], exact: true });
		queryClient.setQueryData(["project", projectId], nextProject);
		return draftFromProject(nextProject);
	};
	return <InstructionsEditor
		key={projectId}
		initial={draftFromProject(project)}
		persist={save}
		refreshError={refreshError}
		onRetryRefresh={() => void query.refetch()}
		onSaveState={onSaveState}
		onSaved={() => {
			void queryClient.invalidateQueries({ queryKey: ["project", projectId] });
			void queryClient.invalidateQueries({ queryKey: ["project-config", projectId] });
			void queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
		}}
	/>;
}

export function InstructionsField({ label, htmlFor, hint, children }: { label: string; htmlFor: string; hint?: ReactNode; children: ReactNode }) {
	return <section className="flex flex-col gap-(--size-settings-section-inner-gap)">
		<div className="flex flex-col gap-1 px-(--settings-row-inset)">
			<label className="text-sm font-medium leading-5 text-foreground" htmlFor={htmlFor}>{label}</label>
			{hint ? <div className="text-pretty text-control leading-4 text-settings-muted">{hint}</div> : null}
		</div>
		<div className="settings-grouped-rows"><div className="settings-content-row">{children}</div></div>
	</section>;
}

export function InstructionsEditor({ initial, persist, refreshError, onRetryRefresh, onSaveState, onSaved, readOnlyMessage, validate }: {
	initial: InstructionsDraft;
	persist: (values: InstructionsDraft, baseline: InstructionsDraft) => Promise<InstructionsDraft>;
	refreshError?: string;
	onRetryRefresh: () => void;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
	onSaved: () => void;
	readOnlyMessage?: string;
	validate?: (value: string) => string | undefined;
}) {
	const { t } = useTranslation();
	const [draft, setDraft] = useState<InstructionsDraft>(initial);
	const [saved, setSaved] = useState<InstructionsDraft>(initial);
	const [savedAt, setSavedAt] = useState(false);
	const upstream = useRef<InstructionsDraft>(initial);

	const dirty = !draftsEqual(normalizeDraft(draft), normalizeDraft(saved));
	const errors = { agentRules: validate?.(draft.agentRules), orchestratorRules: validate?.(draft.orchestratorRules) };
	const invalid = Boolean(errors.agentRules || errors.orchestratorRules);

	const mutation = useMutation({
		mutationFn: ({ values, baseline }: { values: InstructionsDraft; baseline: InstructionsDraft }) => persist(values, baseline),
		onSuccess: (nextSaved, { values: submitted }) => {
			upstream.current = nextSaved;
			setSaved(nextSaved);
			setDraft((current) => ({
				agentRules: current.agentRules === submitted.agentRules ? nextSaved.agentRules : current.agentRules,
				orchestratorRules: current.orchestratorRules === submitted.orchestratorRules ? nextSaved.orchestratorRules : current.orchestratorRules,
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
			unsaveable: dirty && invalid,
			requestPending: mutation.isPending,
			error: mutation.error instanceof Error ? mutation.error.message : undefined,
		});
	}, [dirty, invalid, mutation.error, mutation.isError, mutation.isPending, onSaveState, savedAt]);

	useEffect(() => () => onSaveState?.({ phase: "idle" }), [onSaveState]);

	const update = <K extends keyof InstructionsDraft>(key: K, value: InstructionsDraft[K]) => {
		setDraft((current) => ({ ...current, [key]: value }));
		setSavedAt(false);
		if (mutation.isError) mutation.reset();
	};

	const submit = () => {
		if (mutation.isPending || readOnlyMessage || invalid || !dirty) return;
		mutation.mutate({ values: draft, baseline: saved });
	};
	const locked = mutation.isPending || Boolean(readOnlyMessage);

	return <form id="project-settings-form" className="flex min-h-full shrink-0 flex-col gap-(--size-settings-section-gap)" onSubmit={(event) => { event.preventDefault(); submit(); }}>
		{readOnlyMessage ? <p role="note" className="text-xs text-settings-label">{readOnlyMessage}</p> : null}
		{refreshError ? (
			<div className="flex items-center justify-between gap-3 rounded-lg border border-error/30 bg-error/5 px-3 py-2 text-xs text-error" role="alert">
				<span>{refreshError}</span>
				<Button type="button" variant="quiet" size="sm" onClick={onRetryRefresh}>{t("settings.project.retry")}</Button>
			</div>
		) : null}
		{([
			["agentRules", "projectAgentRules", "worker"],
			["orchestratorRules", "projectOrchestratorRules", "orchestrator"],
		] as const).map(([field, id, role]) => <InstructionsField key={field}
			htmlFor={id}
			label={t(`settings.project.${role}Instructions`)}
			hint={<><p>{t(`settings.project.${role}InstructionsHint`)}</p>{errors[field] ? <p role="alert" className="text-error">{errors[field]}</p> : null}</>}
		>
			<textarea
				id={id}
				className="settings-field-control min-h-40 w-full px-4 py-3 text-sm"
				disabled={locked}
				placeholder={t(`settings.project.${role}InstructionsPlaceholder`)}
				value={draft[field]}
				onChange={(event) => update(field, event.target.value)}
			/>
		</InstructionsField>)}
		<div className="flex-1" />
		<SettingsSaveFooter
			dirty={dirty}
			disabled={locked || invalid}
			error={mutation.isError ? mutation.error instanceof Error ? mutation.error.message : t("settings.project.saveFailed") : undefined}
		/>
	</form>;
}

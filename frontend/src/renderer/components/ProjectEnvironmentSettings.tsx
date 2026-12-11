import { apiErrorException } from "../lib/api-error-exception";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, FileCode2, Plus, Trash2 } from "@/components/app-icons";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { useCloudCp } from "../hooks/useCloudCp";
import { workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import type { ProjectSettingsSaveState } from "./ProjectSettingsForm";
import { Button } from "./ui/button";
import { ProjectSettingsSection } from "@aoagents/product-ui";

type Row = { name: string; value: string; visible: boolean };
type Project = components["schemas"]["Project"];

const rowsFromEnv = (env?: Record<string, string>): Row[] =>
	Object.entries(env ?? {}).map(([name, value]) => ({ name, value, visible: false }));

function parsePastedEnv(text: string): { rows: Row[]; invalidLine?: number } {
	const rows: Row[] = [];
	const names = new Set<string>();
	for (const [index, source] of text.split(/\r?\n/).entries()) {
		const line = source.trim();
		if (!line || line.startsWith("#")) continue;
		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
		if (!match) return { rows: [], invalidLine: index + 1 };
		const name = match[1];
		const folded = name.toUpperCase();
		if (folded.startsWith("AO_") || names.has(folded)) return { rows: [], invalidLine: index + 1 };
		names.add(folded);
		let value = match[2].trim();
		if (value.startsWith('"') || value.startsWith("'")) {
			const quoted = /^(['"])(.*)\1(?:\s*#.*)?$/.exec(value);
			if (!quoted) return { rows: [], invalidLine: index + 1 };
			value = quoted[2];
			if (quoted[1] === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
		} else {
			value = value.replace(/\s+#.*$/, "").trimEnd();
		}
		if (value.includes("\0")) return { rows: [], invalidLine: index + 1 };
		rows.push({ name, value, visible: false });
	}
	return { rows };
}

export function ProjectEnvironmentSettings({ projectId, onSaveState }: { projectId: string; onSaveState?: (state: ProjectSettingsSaveState) => void }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: ["project", projectId],
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/projects/{id}", { params: { path: { id: projectId } } });
			if (error) throw apiErrorException(error);
			if (data?.status !== "ok") throw new Error(t("settings.project.degraded"));
			return data.project as Project;
		},
	});
	if (query.isLoading) return <div className="project-settings-form" aria-busy="true" aria-label={t("settings.project.loading")}><section><div className="settings-grouped-rows flex w-full flex-col"><div className="settings-row-bar" /></div></section></div>;
	if (query.isError || !query.data) return <div className="flex flex-col items-start gap-3 px-(--settings-row-inset)"><p role="alert" className="text-sm text-error">{query.error instanceof Error ? query.error.message : t("settings.project.loadFailed")}</p><Button type="button" variant="quiet" size="sm" onClick={() => void query.refetch()}>{t("settings.project.retry")}</Button></div>;
	const save = async (env: Record<string, string>, envRemove: string[], removalsTouched: boolean) => {
		// Refresh before the whole-config PUT so this page cannot erase changes made elsewhere.
		const current = await apiClient.GET("/api/v1/projects/{id}", { params: { path: { id: projectId } } });
		if (current.error) throw apiErrorException(current.error);
		if (current.data?.status !== "ok" || !current.data.project) throw new Error(t("settings.project.degraded"));
		const project = current.data.project as Project;
		// A removal draft this editor never touched must not erase removals
		// another editor added since mount: keep the refreshed list, while an
		// intentional clear still submits an empty one.
		const effectiveRemove = removalsTouched ? envRemove : project.config?.envRemove ?? [];
		const { error: updateError } = await apiClient.PUT("/api/v1/projects/{id}", {
			params: { path: { id: projectId } },
			body: { displayName: project.name, config: { ...project.config, env, envRemove: effectiveRemove.length ? effectiveRemove : undefined } },
		});
		if (updateError) throw apiErrorException(updateError);
		return effectiveRemove;
	};
	return <VariablesEditor key={projectId} initial={query.data.config?.env} initialRemove={query.data.config?.envRemove} removals description={t("settings.project.environmentDescription")} persist={save} onSaveState={onSaveState} onSaved={() => {
		void queryClient.invalidateQueries({ queryKey: ["project", projectId] });
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
	}} />;
}

/**
 * A Cloud project's environment variables, kept encrypted on the control
 * plane. Only an organization owner or admin sees and changes their values;
 * everyone else sees their names, read-only.
 */
export function CloudProjectEnvironmentSettings({ projectId, cloudOrgId, onSaveState }: { projectId: string; cloudOrgId: string; onSaveState?: (state: ProjectSettingsSaveState) => void }) {
	const { t } = useTranslation();
	const { client, ready, baseUrl } = useCloudCp();
	const queryClient = useQueryClient();
	const queryKey = ["cloud-project-environment", baseUrl, cloudOrgId, projectId];
	const query = useQuery({
		queryKey, enabled: ready, retry: false,
		queryFn: ({ signal }) => client.getProjectEnvironment(cloudOrgId, projectId, { signal }),
	});
	if (!ready) return <p className="px-(--settings-row-inset) text-sm text-error" role="alert">{t("settings.cloudProject.signIn")}</p>;
	if (query.isLoading) return <div className="project-settings-form" aria-busy="true" aria-label={t("settings.project.loading")}><section><div className="settings-grouped-rows flex w-full flex-col"><div className="settings-row-bar" /></div></section></div>;
	if (query.isError || !query.data) return <div className="flex flex-col items-start gap-3 px-(--settings-row-inset)"><p role="alert" className="text-sm text-error">{query.error instanceof Error ? query.error.message : t("settings.project.loadFailed")}</p><Button type="button" variant="quiet" size="sm" onClick={() => void query.refetch()}>{t("settings.project.retry")}</Button></div>;
	const environment = query.data;
	const initial = Object.fromEntries(environment.variables.map((variable) => [variable.name, variable.value ?? ""]));
	return <VariablesEditor key={`${cloudOrgId}/${projectId}`} initial={initial} readOnly={!environment.editable}
		description={`${t("settings.cloudProject.environmentDescription")}${environment.editable ? "" : ` ${t("settings.cloudProject.environmentReadOnly")}`}`}
		note={t("settings.cloudProject.environmentNote")}
		persist={async (env) => {
			const saved = await client.putProjectEnvironment(cloudOrgId, projectId, env);
			queryClient.setQueryData(queryKey, saved);
			return [];
		}}
		onSaveState={onSaveState} onSaved={() => undefined} />;
}

function VariablesEditor({ initial, initialRemove, removals = false, description, note, readOnly = false, persist, onSaveState, onSaved }: {
	initial?: Record<string, string>;
	/** Local projects only: names stripped from worker environments before launch. */
	initialRemove?: string[];
	/** Whether the removals editor renders at all (the Cloud control plane has no removals). */
	removals?: boolean;
	description: string;
	/** Who can read the values once they are set, under the description. */
	note?: string;
	/** Names only: a Cloud member who is not an owner or admin cannot see or change the values. */
	readOnly?: boolean;
	persist: (env: Record<string, string>, envRemove: string[], removalsTouched: boolean) => Promise<string[]>;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
	onSaved: () => void;
}) {
	const { t } = useTranslation();
	const attempted = useRef<string | null>(null);
	const [rows, setRows] = useState(() => rowsFromEnv(initial));
	const [removeRows, setRemoveRows] = useState<string[]>(() => initialRemove ?? []);
	const [saved, setSaved] = useState(() => JSON.stringify(initial ?? {}));
	const [savedRemove, setSavedRemove] = useState(() => JSON.stringify(initialRemove ?? []));
	const [error, setError] = useState<string | null>(null);
	const [savedAt, setSavedAt] = useState(false);
	const [activeTab, setActiveTab] = useState<"variables" | "paste">("variables");
	const [pasteText, setPasteText] = useState("");
	const [importedCount, setImportedCount] = useState<number | null>(null);
	const filled = rows.filter(({ name, value }) => name !== "" || value !== "");
	const filledRemovals = removeRows.filter((name) => name !== "");
	const dirty = JSON.stringify(Object.fromEntries(filled.map(({ name, value }) => [name, value]))) !== saved
		|| JSON.stringify(filledRemovals) !== savedRemove;
	// A removal name follows the env grammar minus the reserved AO_ prefix; a
	// configured removal can never strip a pin, but it also cannot spoof one.
	const removalsDraft = (() => {
		const names = new Set<string>();
		for (const name of filledRemovals) {
			const folded = name.toUpperCase();
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || folded.startsWith("AO_") || names.has(folded)) return null;
			names.add(folded);
		}
		return filledRemovals;
	})();
	// The env map this draft would save, or null while a name is invalid or duplicated.
	const envDraft = (() => {
		const env: Record<string, string> = {};
		const names = new Set<string>();
		for (const row of filled) {
			const folded = row.name.toUpperCase();
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.name) || names.has(folded)) return null;
			names.add(folded);
			env[row.name] = row.value;
		}
		return env;
	})();
	const unsaveable = dirty && (envDraft === null || removalsDraft === null);
	// Whether this editor changed the removal draft: an untouched draft must not
	// erase removals another editor added between mount and save.
	const removalsTouched = JSON.stringify(filledRemovals) !== savedRemove;
	const mutation = useMutation({
		mutationFn: async ({ env, envRemove, removalsTouched }: { env: Record<string, string>; envRemove: string[]; removalsTouched: boolean }) => {
			const persistedRemove = await persist(env, envRemove, removalsTouched);
			return { env, envRemove: persistedRemove, submittedRemove: envRemove, removalsTouched };
		},
		onSuccess: ({ env, envRemove, submittedRemove, removalsTouched }) => {
			setSaved(JSON.stringify(env));
			// Reconcile only while the draft still holds what this save submitted:
			// an untouched draft adopts removals another editor added (the
			// refreshed list above), while an edit made while the request ran
			// stays in the draft and keeps reporting itself as changed.
			if (!removalsTouched && JSON.stringify(removeRows.filter((name) => name !== "")) === JSON.stringify(submittedRemove)) {
				setRemoveRows(envRemove.length ? envRemove : []);
			}
			setSavedRemove(JSON.stringify(envRemove));
			setSavedAt(true);
			onSaved();
		},
	});
	useEffect(() => {
		onSaveState?.({
			phase: mutation.isError ? "failed" : mutation.isPending ? "saving" : dirty ? "pending" : savedAt ? "saved" : "idle",
			dirty,
			unsaveable,
			requestPending: mutation.isPending,
			error: mutation.error instanceof Error ? mutation.error.message : undefined,
		});
	}, [dirty, mutation.error, mutation.isError, mutation.isPending, onSaveState, savedAt, unsaveable]);
	const showEmpty = rows.length === 0 && activeTab === "variables";
	const update = (next: Row[]) => { attempted.current = null; setRows(next); setError(null); setSavedAt(false); setImportedCount(null); };
	const importPasted = () => {
		const parsed = parsePastedEnv(pasteText);
		if (parsed.invalidLine || parsed.rows.length === 0) {
			setError(t("settings.project.envPasteInvalid", { line: parsed.invalidLine ?? 1 }));
			return;
		}
		const next = [...rows];
		for (const row of parsed.rows) {
			const existing = next.findIndex((item) => item.name.toUpperCase() === row.name.toUpperCase());
			if (existing < 0) next.push(row);
			else next[existing] = { ...row, name: next[existing].name };
		}
		update(next);
		setImportedCount(parsed.rows.length);
		setPasteText("");
		setActiveTab("variables");
	};
	// A draft that cannot be saved must still tell the dialog, or a pending close waits forever.
	const reject = (message: string) => {
		setError(message);
		onSaveState?.({ phase: "failed", dirty, requestPending: false, error: message });
	};
	const save = () => {
		if (readOnly) return;
		if (activeTab === "paste" && pasteText.trim()) {
			reject(t("settings.project.envPastePending"));
			return;
		}
		const env: Record<string, string> = {};
		const names = new Set<string>();
		for (const row of filled) {
			const name = row.name;
			const folded = name.toUpperCase();
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || names.has(folded)) {
				reject(t("settings.project.envInvalid"));
				return;
			}
			names.add(folded);
			env[name] = row.value;
		}
		if (removals && removalsDraft === null) {
			reject(t("settings.project.envRemoveInvalid"));
			return;
		}
		setError(null);
		// Autosave does not send the same draft again after this save fails.
		attempted.current = JSON.stringify([env, removalsDraft]);
		mutation.mutate({ env, envRemove: removals && removalsDraft ? removalsDraft : [], removalsTouched });
	};
	// Autosave: a draft with valid, unique names saves shortly after the last edit.
	useEffect(() => {
		if (readOnly || !dirty || mutation.isPending || activeTab !== "variables" || envDraft === null || (removals && removalsDraft === null)) return;
		const key = JSON.stringify([envDraft, removalsDraft]);
		if (attempted.current === key) return;
		const timer = window.setTimeout(() => { attempted.current = key; mutation.mutate({ env: envDraft, envRemove: removals && removalsDraft ? removalsDraft : [], removalsTouched }); }, 700);
		return () => window.clearTimeout(timer);
	}, [activeTab, dirty, mutation, removeRows, rows]); // eslint-disable-line react-hooks/exhaustive-deps
	return <form id="project-settings-form" className="project-settings-form flex min-h-full flex-col gap-(--size-settings-section-inner-gap)" onSubmit={(event) => { event.preventDefault(); save(); }}>
		<p className="px-(--settings-row-inset) text-sm leading-5 text-settings-muted">{description}</p>
		{note ? <p className="px-(--settings-row-inset) text-sm leading-5 text-settings-muted">{note}</p> : null}
		{readOnly ? <ProjectSettingsSection title={t("settings.project.environmentVariables")} titleHidden grouped>
			{rows.length === 0 ? <div className="settings-row-bar"><span className="text-sm leading-5 text-settings-label">{t("settings.project.environmentEmptyTitle")}</span></div>
				: rows.map((row) => <div className="settings-row-bar gap-2" key={row.name}>
					<span className="min-w-0 flex-1 truncate font-mono text-sm text-settings-label">{row.name}</span>
					<span aria-hidden="true" className="text-sm text-settings-muted">••••••••</span>
				</div>)}
		</ProjectSettingsSection> : showEmpty ? <ProjectSettingsSection title={t("settings.project.environmentVariables")} titleHidden grouped>
			<div className="settings-row-bar">
				<span className="text-sm leading-5 text-settings-label">{t("settings.project.environmentEmptyTitle")}</span>
				<div className="flex items-center gap-2">
					<Button onClick={() => { setActiveTab("paste"); setError(null); }} type="button" variant="quiet" size="sm"><FileCode2 aria-hidden="true" />{t("settings.project.pasteVariables")}</Button>
					<Button onClick={() => update([...rows, { name: "", value: "", visible: false }])} type="button" variant="quiet" size="sm"><Plus aria-hidden="true" />{t("settings.project.addVariable")}</Button>
				</div>
			</div>
		</ProjectSettingsSection> : activeTab === "variables" ? <><ProjectSettingsSection title={t("settings.project.environmentVariables")} titleHidden grouped>
			{rows.map((row, index) => <div className="settings-row-bar gap-2" key={index}>
				<input aria-label={`${t("settings.project.envName")} ${index + 1}`} className="settings-field-control h-(--size-settings-action-height) min-w-0 flex-1 rounded-[var(--field-radius,var(--radius-md))]!" placeholder={t("settings.project.envName")} value={row.name} onChange={(event) => update(rows.map((item, i) => i === index ? { ...item, name: event.target.value } : item))} />
				<input aria-label={`${t("settings.project.envValue")} ${index + 1}`} autoComplete="off" className="settings-field-control h-(--size-settings-action-height) min-w-0 flex-1 rounded-[var(--field-radius,var(--radius-md))]!" placeholder={t("settings.project.envValue")} type={row.visible ? "text" : "password"} value={row.value} onChange={(event) => update(rows.map((item, i) => i === index ? { ...item, value: event.target.value } : item))} />
				<Button aria-label={row.visible ? t("settings.project.hideVariable") : t("settings.project.showVariable")} className="shrink-0" onClick={() => update(rows.map((item, i) => i === index ? { ...item, visible: !item.visible } : item))} size="icon-sm" title={row.visible ? t("settings.project.hideVariable") : t("settings.project.showVariable")} type="button" variant="quiet">{row.visible ? <EyeOff className="size-icon-sm" aria-hidden="true" /> : <Eye className="size-icon-sm" aria-hidden="true" />}</Button>
				<Button aria-label={t("settings.project.removeVariable", { name: row.name || index + 1 })} className="shrink-0" onClick={() => update(rows.filter((_, i) => i !== index))} size="icon-sm" title={t("settings.project.removeVariable", { name: row.name || index + 1 })} type="button" variant="destructive-ghost"><Trash2 className="size-icon-sm" aria-hidden="true" /></Button>
			</div>)}
		</ProjectSettingsSection>
		<div className="flex items-center justify-end gap-2">
				<Button onClick={() => { setActiveTab("paste"); setError(null); }} type="button" variant="quiet" size="sm"><FileCode2 aria-hidden="true" />{t("settings.project.pasteVariables")}</Button>
				<Button onClick={() => update([...rows, { name: "", value: "", visible: false }])} size="sm" type="button"><Plus aria-hidden="true" />{t("settings.project.addVariable")}</Button>
			</div>
		</> : <ProjectSettingsSection title={t("settings.project.pasteVariables")} grouped><div className="settings-content-row flex flex-col gap-3">
			<p className="text-control leading-4 text-settings-muted">{t("settings.project.envPasteHint")}</p>
			<textarea aria-label={t("settings.project.pasteVariables")} autoComplete="off" className="settings-field-control min-h-(--size-textarea-min) min-w-0 resize-none rounded-[var(--field-radius,var(--radius-md))]! py-2.5 font-mono" id="project-env-paste" onChange={(event) => setPasteText(event.target.value)} spellCheck={false} value={pasteText} />
			<div className="flex justify-end gap-2">
				<Button onClick={() => { setActiveTab("variables"); setPasteText(""); setError(null); }} type="button" variant="quiet" size="sm">{t("settings.project.envPasteCancel")}</Button>
				<Button disabled={!pasteText.trim()} onClick={importPasted} size="sm" type="button">{t("settings.project.importVariables")}</Button>
			</div>
		</div></ProjectSettingsSection>}
		{removals ? <ProjectSettingsSection title={t("settings.project.environmentRemovals")} grouped>
			<p className="px-(--settings-row-inset) text-sm leading-5 text-settings-muted">{t("settings.project.environmentRemovalsHint")}</p>
			{removeRows.map((name, index) => <div className="settings-row-bar gap-2" key={index}>
				<input aria-label={`${t("settings.project.envRemoveName")} ${index + 1}`} className="settings-field-control h-(--size-settings-action-height) min-w-0 flex-1 rounded-md! font-mono" placeholder={t("settings.project.envRemoveName")} value={name} onChange={(event) => { attempted.current = null; setRemoveRows(removeRows.map((item, i) => i === index ? event.target.value : item)); setError(null); setSavedAt(false); }} />
				<Button aria-label={t("settings.project.removeRemovedVariable", { name: name || index + 1 })} className="size-7 shrink-0 p-0 text-settings-muted hover:text-destructive" onClick={() => { attempted.current = null; setRemoveRows(removeRows.filter((_, i) => i !== index)); setError(null); setSavedAt(false); }} size="icon-sm" title={t("settings.project.removeRemovedVariable", { name: name || index + 1 })} type="button" variant="ghost"><Trash2 className="size-3.5" aria-hidden="true" /></Button>
			</div>)}
			<div className="flex items-center justify-end gap-2">
				<Button onClick={() => { attempted.current = null; setRemoveRows([...removeRows, ""]); setError(null); setSavedAt(false); }} type="button" variant="ghost"><Plus aria-hidden="true" />{t("settings.project.addRemovedVariable")}</Button>
			</div>
		</ProjectSettingsSection> : null}
		{importedCount !== null && <p role="status" className="px-(--settings-row-inset) text-xs text-settings-muted">{t("settings.project.envImported", { count: importedCount })}</p>}
		{error && <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{error}</p>}
		{mutation.isError && <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{mutation.error instanceof Error ? mutation.error.message : t("settings.project.saveFailed")}</p>}
	</form>;
}

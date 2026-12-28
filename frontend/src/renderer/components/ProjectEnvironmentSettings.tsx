import { apiErrorException } from "../lib/api-error-exception";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, FileCode2, Plus, Trash2 } from "@/components/app-icons";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { clientForSessionHost } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";
import { useCloudCp } from "../hooks/useCloudCp";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { projectQueryKey } from "../lib/project-query-key";
import type { ProjectSettingsSaveState } from "./ProjectSettingsForm";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { ProjectSettingsSection } from "@aoagents/product-ui";

type Row = { name: string; value: string; visible: boolean };
type Project = components["schemas"]["Project"];

const rowsFromEnv = (env?: Record<string, string>): Row[] =>
	Object.entries(env ?? {}).map(([name, value]) => ({ name, value, visible: false }));

function parsePastedEnv(text: string): { rows: Row[]; invalidLine?: number } {
	const rows: Row[] = [];
	const names = new Set<string>();
	const lines = text.split(/\r?\n/);
	for (let index = 0; index < lines.length; index++) {
		const invalidLine = index + 1;
		const line = lines[index].trimStart();
		if (!line || line.startsWith("#")) continue;
		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
		if (!match) return { rows: [], invalidLine };
		const name = match[1];
		const folded = name.toUpperCase();
		if (folded.startsWith("AO_") || names.has(folded)) return { rows: [], invalidLine };
		names.add(folded);
		let value = match[2];
		if (value.startsWith('"') || value.startsWith("'")) {
			const doubleQuoted = value.startsWith('"');
			const body = doubleQuoted ? String.raw`"((?:\\[\s\S]|[^"\\])*)"` : "'([^']*)'";
			const closed = new RegExp(`^${body}`);
			while (!closed.test(value) && index + 1 < lines.length) value += `\n${lines[++index]}`;
			const quoted = new RegExp(String.raw`^${body}[ \t]*(?:#.*)?\s*$`).exec(value);
			if (!quoted) return { rows: [], invalidLine };
			value = quoted[1];
			if (doubleQuoted) value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
		} else {
			value = value.replace(/\s+#.*$/, "").trimEnd();
		}
		if (value.includes("\0")) return { rows: [], invalidLine };
		rows.push({ name, value, visible: false });
	}
	return { rows };
}

export function ProjectEnvironmentSettings({ projectId, hostId, onSaveState, asOrchestrator = false }: { projectId: string; hostId?: HostId; onSaveState?: (state: ProjectSettingsSaveState) => void; asOrchestrator?: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: projectQueryKey(projectId, hostId),
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{id}", { params: { path: { id: projectId } } });
			if (error) throw apiErrorException(error);
			if (data?.status !== "ok") throw new Error(t(asOrchestrator ? "settings.orchestrator.degraded" : "settings.project.degraded"));
			return data.project as Project;
		},
	});
	if (query.isLoading) return <div aria-busy="true" aria-label={t(asOrchestrator ? "settings.orchestrator.loading" : "settings.project.loading")}><section><div className="settings-grouped-rows flex w-full flex-col"><div className="settings-row-bar" /></div></section></div>;
	if (query.isError || !query.data) return <div className="flex flex-col items-start gap-3 px-(--settings-row-inset)"><p role="alert" className="text-sm text-error">{query.error instanceof Error ? query.error.message : t(asOrchestrator ? "settings.orchestrator.loadFailed" : "settings.project.loadFailed")}</p><Button type="button" variant="quiet" size="sm" onClick={() => void query.refetch()}>{t("settings.project.retry")}</Button></div>;
	const save = async (env: Record<string, string>) => {
		// Refresh before the whole-config PUT so this page cannot erase changes made elsewhere.
		const daemon = clientForSessionHost(hostId);
		const current = await daemon.GET("/api/v1/projects/{id}", { params: { path: { id: projectId } } });
		if (current.error) throw apiErrorException(current.error);
		if (current.data?.status !== "ok" || !current.data.project) throw new Error(t(asOrchestrator ? "settings.orchestrator.degraded" : "settings.project.degraded"));
		const project = current.data.project as Project;
		const { error: updateError } = await daemon.PUT("/api/v1/projects/{id}", {
			params: { path: { id: projectId } },
			body: { displayName: project.name, config: { ...project.config, env } },
		});
		if (updateError) throw apiErrorException(updateError);
	};
	return <VariablesEditor key={projectId} initial={query.data.config?.env} description={t("settings.project.environmentDescription")} persist={save} onSaveState={onSaveState} onSaved={() => {
		void queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, hostId) });
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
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
	if (query.isLoading) return <div aria-busy="true" aria-label={t("settings.project.loading")}><section><div className="settings-grouped-rows flex w-full flex-col"><div className="settings-row-bar" /></div></section></div>;
	if (query.isError || !query.data) return <div className="flex flex-col items-start gap-3 px-(--settings-row-inset)"><p role="alert" className="text-sm text-error">{query.error instanceof Error ? query.error.message : t("settings.project.loadFailed")}</p><Button type="button" variant="quiet" size="sm" onClick={() => void query.refetch()}>{t("settings.project.retry")}</Button></div>;
	const environment = query.data;
	const initial = Object.fromEntries(environment.variables.map((variable) => [variable.name, variable.value ?? ""]));
	return <VariablesEditor key={`${cloudOrgId}/${projectId}`} initial={initial} readOnly={!environment.editable}
		description={`${t("settings.cloudProject.environmentDescription")}${environment.editable ? "" : ` ${t("settings.cloudProject.environmentReadOnly")}`}`}
		note={t("settings.cloudProject.environmentNote")}
		persist={async (env) => {
			const saved = await client.putProjectEnvironment(cloudOrgId, projectId, env);
			queryClient.setQueryData(queryKey, saved);
		}}
		onSaveState={onSaveState} onSaved={() => undefined} />;
}

function VariablesEditor({ initial, description, note, readOnly = false, persist, onSaveState, onSaved }: {
	initial?: Record<string, string>;
	description: string;
	/** Who can read the values once they are set, under the description. */
	note?: string;
	/** Names only: a Cloud member who is not an owner or admin cannot see or change the values. */
	readOnly?: boolean;
	persist: (env: Record<string, string>) => Promise<void>;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
	onSaved: () => void;
}) {
	const { t } = useTranslation();
	const attempted = useRef<string | null>(null);
	const [rows, setRows] = useState(() => rowsFromEnv(initial));
	const [saved, setSaved] = useState(() => JSON.stringify(initial ?? {}));
	const [error, setError] = useState<string | null>(null);
	const [savedAt, setSavedAt] = useState(false);
	const [activeTab, setActiveTab] = useState<"variables" | "paste">("variables");
	const [pasteText, setPasteText] = useState("");
	const [importedCount, setImportedCount] = useState<number | null>(null);
	const filled = rows.filter(({ name, value }) => name !== "" || value !== "");
	const dirty = JSON.stringify(Object.fromEntries(filled.map(({ name, value }) => [name, value]))) !== saved;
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
	const unsaveable = dirty && envDraft === null;
	const mutation = useMutation({
		mutationFn: async (env: Record<string, string>) => {
			await persist(env);
			return env;
		},
		onSuccess: (env) => {
			setSaved(JSON.stringify(env));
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
		setError(null);
		// Autosave does not send the same draft again after this save fails.
		attempted.current = JSON.stringify(env);
		mutation.mutate(env);
	};
	// Autosave: a draft with valid, unique names saves shortly after the last edit.
	useEffect(() => {
		if (readOnly || !dirty || mutation.isPending || activeTab !== "variables" || envDraft === null) return;
		const key = JSON.stringify(envDraft);
		if (attempted.current === key) return;
		const timer = window.setTimeout(() => { attempted.current = key; mutation.mutate(envDraft); }, 700);
		return () => window.clearTimeout(timer);
	}, [activeTab, dirty, mutation, rows]); // eslint-disable-line react-hooks/exhaustive-deps
	return <form id="project-settings-form" className="flex min-h-full flex-col gap-(--size-settings-section-inner-gap)" onSubmit={(event) => { event.preventDefault(); save(); }}>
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
				<Tooltip>
					<TooltipTrigger asChild>
						<Button aria-label={row.visible ? t("settings.project.hideVariable") : t("settings.project.showVariable")} className="shrink-0" onClick={() => update(rows.map((item, i) => i === index ? { ...item, visible: !item.visible } : item))} size="icon-sm" type="button" variant="quiet">{row.visible ? <EyeOff className="size-icon-sm" aria-hidden="true" /> : <Eye className="size-icon-sm" aria-hidden="true" />}</Button>
					</TooltipTrigger>
					<TooltipContent>{row.visible ? t("settings.project.hideVariable") : t("settings.project.showVariable")}</TooltipContent>
				</Tooltip>
				<Tooltip>
					<TooltipTrigger asChild>
						<Button aria-label={t("settings.project.removeVariable", { name: row.name || index + 1 })} className="shrink-0" onClick={() => update(rows.filter((_, i) => i !== index))} size="icon-sm" type="button" variant="destructive-ghost"><Trash2 className="size-icon-sm" aria-hidden="true" /></Button>
					</TooltipTrigger>
					<TooltipContent>{t("settings.project.removeVariable", { name: row.name || index + 1 })}</TooltipContent>
				</Tooltip>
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
		{importedCount !== null && <p role="status" className="px-(--settings-row-inset) text-xs text-settings-muted">{t("settings.project.envImported", { count: importedCount })}</p>}
		{error && <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{error}</p>}
		{mutation.isError && <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{mutation.error instanceof Error ? mutation.error.message : t("settings.project.saveFailed")}</p>}
	</form>;
}

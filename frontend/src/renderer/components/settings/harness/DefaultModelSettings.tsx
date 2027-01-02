import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { agentModelsQueryOptions } from "../../../hooks/useAgentModelsQuery";
import { useAgentReadinessQuery } from "../../../hooks/useAgentReadinessQuery";
import { useSettings, useUpdateHarnessDefault, useUpdateStandaloneDefault } from "../../../hooks/useSettings";
import { agentLabel } from "../../../lib/agent-options";
import { isLaunchableAgent } from "../../../lib/agent-select-options";
import { LOCAL_HOST } from "../../../lib/hosts";
import { RequiredAgentField } from "../../CreateProjectAgentSheet";
import { AgentModelField } from "../ProjectAgentRoleControls";
import { HarnessDetailGroup, HarnessDetailRow } from "./harness-ui";

type DefaultChoice = { model: string; effort: string };

/**
 * A saved default model and effort, picked from the agent's catalog. A model
 * the catalog does not list stays shown with a note that new sessions start on
 * the agent's default instead. One change (a model with its effort, or a
 * clear) reaches `onChange` once.
 */
function DefaultModelPicker({ agentId, hostId, value, onChange }: { agentId: string; hostId?: string; value: DefaultChoice; onChange: (next: DefaultChoice) => void }) {
	const { t } = useTranslation();
	// A mode catalog (Amp) saves its mode as the model; the field reports a pick
	// as a model and a mode change together, which one render collects.
	const [edit, setEdit] = useState<{ model: string; mode: string; effort: string }>();
	// The same catalog read the field makes. A new model saves with an effort it
	// offers: the field's own reset can arrive after this save, and a model whose
	// levels are known never keeps one it lacks.
	const catalog = useQuery(agentModelsQueryOptions(agentId, "", hostId));
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;
	const modelsRef = useRef(catalog.data?.models);
	modelsRef.current = catalog.data?.models;
	useEffect(() => {
		if (!edit) return;
		const model = edit.model || edit.mode;
		const efforts = modelsRef.current?.find((item) => item.id === model)?.efforts;
		const effort = edit.effort && efforts && !efforts.includes(edit.effort) ? "" : edit.effort;
		onChangeRef.current({ model, effort });
		setEdit(undefined);
	}, [edit]);
	const current = edit ?? { model: value.model, mode: value.model, effort: value.effort };
	const change = (patch: Partial<typeof current>) => setEdit((pending) => ({ ...(pending ?? current), ...patch }));
	return <AgentModelField
		role="default" pinCatalogDefaults agentId={agentId} projectId="" hostId={hostId}
		model={current.model} savedModel={value.model} mode={current.mode} effort={current.effort}
		pinnedNote={t("settings.models.defaultNotListed", { agent: agentLabel(agentId) })}
		warningClassName="basis-full"
		onModelChange={(model) => change({ model })} onModeChange={(mode) => change({ mode })}
		onEffortChange={(effort) => change({ effort })} onValidityChange={() => {}}
	/>;
}

/** Saves in click order and shows the newest pick until no save is left waiting. */
function useQueuedDefault<T>(scope: string, saved: T, save: (next: T) => Promise<unknown>) {
	const [draft, setDraft] = useState<{ scope: string; value: T }>();
	const queue = useRef<Promise<unknown>>(Promise.resolve());
	const waiting = useRef(0);
	const set = (value: T) => {
		setDraft({ scope, value });
		waiting.current += 1;
		queue.current = queue.current.then(() => save(value)).catch(() => undefined).finally(() => {
			waiting.current -= 1;
			if (waiting.current === 0) setDraft(undefined);
		});
	};
	return [draft?.scope === scope ? draft.value : saved, set] as const;
}

/** Settings → Agents → an agent → Models: the model its new sessions start on. */
export function HarnessDefaultModelRow({ agentId, hostId }: { agentId: string; hostId?: string }) {
	const { t } = useTranslation();
	const { settings } = useSettings(hostId);
	const { update, error } = useUpdateHarnessDefault(hostId);
	const saved = settings?.harnessDefaults?.[agentId];
	const [value, setValue] = useQueuedDefault<DefaultChoice>(`${hostId ?? LOCAL_HOST}:${agentId}`,
		{ model: saved?.defaultModel ?? "", effort: saved?.defaultEffort ?? "" },
		(next) => update({ agentId, defaultModel: next.model, defaultEffort: next.effort }));
	return <div className="flex shrink-0 flex-col gap-1">
		<HarnessDetailGroup title={t("settings.models.defaultModel")}>
			<HarnessDetailRow label={agentLabel(agentId)}>
				<DefaultModelPicker agentId={agentId} hostId={hostId} value={value} onChange={setValue} />
			</HarnessDetailRow>
		</HarnessDetailGroup>
		{error ? <p role="alert" className="text-xs text-error">{error}</p> : null}
	</div>;
}

/** Settings → Agents: the agent and model a session without a project starts on. */
export function StandaloneDefaultSettings({ hostId }: { hostId?: string }) {
	const { t } = useTranslation();
	const { settings } = useSettings(hostId);
	const agents = useAgentReadinessQuery(true, hostId);
	const { update, error } = useUpdateStandaloneDefault(hostId);
	const saved = settings?.standaloneDefault;
	const [value, setValue] = useQueuedDefault(hostId ?? LOCAL_HOST,
		{ agent: saved?.agent ?? "", model: saved?.model ?? "", effort: saved?.effort ?? "" },
		(next) => update(next));
	const label = t("settings.harness.standalone.agent");
	return <div className="flex shrink-0 flex-col gap-1 pb-3">
		<HarnessDetailGroup title={t("settings.harness.standalone.title")}>
			<HarnessDetailRow label={label}>
				<RequiredAgentField id="standalone-default-agent" variant="settings-control" label={`${label} · ${value.agent ? agentLabel(value.agent) : t("settings.harness.standalone.lastUsed")}`}
					placeholder={t("settings.harness.standalone.lastUsed")} noneLabel={t("settings.harness.standalone.lastUsed")}
					agents={hostId ? agents.data?.agents.filter(isLaunchableAgent) : agents.data?.agents} hostId={hostId}
					disabled={!settings} value={value.agent}
					// A new agent starts on its own default model until one is picked.
					onChange={(agent) => setValue(agent === value.agent ? value : { agent, model: "", effort: "" })} />
			</HarnessDetailRow>
			{value.agent ? <HarnessDetailRow label={t("settings.harness.standalone.model")}>
				<DefaultModelPicker agentId={value.agent} hostId={hostId} value={value}
					onChange={(next) => setValue({ agent: value.agent, ...next })} />
			</HarnessDetailRow> : null}
		</HarnessDetailGroup>
		{error ? <p role="alert" className="text-xs text-error">{error}</p> : null}
	</div>;
}

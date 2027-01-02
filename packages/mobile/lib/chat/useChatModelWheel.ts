import { useCallback, useEffect, useMemo, useRef } from "react";
import { priorityOf } from "../agentPicker";
import { AUTOMATIC_MODEL, repickedSwitch } from "../agentSwitch";
import { cloudAgentLabel } from "../cloud/agents";

import { useEffortSliderSwitch } from "../useEffortSlider";
import type { WheelItem } from "../model-list";
import type { ChatTurnSettingsControlProps } from "./ChatTurnSettingsControl.types";
import { splitModelChoices, turnSettingsRows, turnSettingTopic, turnSettingWrite, type TurnSettingRow } from "./turnSettingsModel";

const AGENT_NAMES: Record<string, string> = { copilot: "Copilot", gemini: "Gemini", aider: "Aider", amp: "Amp", goose: "Goose", qwen: "Qwen" };

export function agentName(id: string | undefined, label?: string): string {
	if (id === "claude-code") return "Claude";
	if (label && label !== id) return label;
	if (!id) return "Agent";
	const known = cloudAgentLabel(id);
	if (known !== id) return known;
	return AGENT_NAMES[id] ?? id.split(/[-_]/).map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part)).join(" ");
}

function modelsOf(otherAgents: ChatTurnSettingsControlProps["otherAgents"], agentId: string) {
	return otherAgents?.allModels?.[agentId]?.() ?? otherAgents?.models[agentId];
}

function defaultModelOf(otherAgents: ChatTurnSettingsControlProps["otherAgents"], agentId: string): string | undefined {
	const list = modelsOf(otherAgents, agentId);
	const listed = [...(list?.models ?? []), ...(list?.older ?? [])];
	if (list?.defaultId !== undefined) return listed.some((model) => model.id === list.defaultId) ? list.defaultId : undefined;
	return list?.defaultLabel ? listed.find((model) => model.label === list.defaultLabel)?.id : undefined;
}

function otherAgentItems(otherAgents: ChatTurnSettingsControlProps["otherAgents"], agentId: string): WheelItem[] {
	const list = modelsOf(otherAgents, agentId);
	const listed = [...(list?.models ?? []), ...(list?.older ?? [])];
	const starredId = defaultModelOf(otherAgents, agentId);
	return [
		...(starredId ? [] : [{ key: AUTOMATIC_MODEL, label: list?.defaultLabel ?? "Default", starred: true, modelId: list?.defaultId }]),
		...listed.map((model) => ({ key: model.id, label: model.label, unavailableReason: model.unavailableReason, starred: model.id === starredId })),
	];
}

export type WheelAgent = {
	id: string;
	label: string;
	/** Built when first read: only the agent on show, and the search page, need theirs. */
	readonly models: WheelItem[];
	catalogTotal?: number;
	defaultAlias?: string;
};

export function wheelChoice(agent: WheelAgent | undefined, key: string): WheelItem | undefined {
	return agent?.models.find((model) => model.key === key || (model.starred && key === agent.defaultAlias));
}

export function agentHeld(agentId: string, locked: boolean, chosenAgent: string, runningAgent?: string): boolean {
	return locked && agentId !== chosenAgent && agentId !== runningAgent;
}

export type WheelSetting = { id: string; label: string; kind: "boolean"; on: boolean } | { id: string; label: string; kind: "select"; value: string };

export function useChatModelWheel({ snapshot, models, options, disabled, onSettings, onOption, otherAgents, fastOnEffort = false, expanded = false }: ChatTurnSettingsControlProps & { fastOnEffort?: boolean; expanded?: boolean }) {
	const rows = useMemo(() => turnSettingsRows(snapshot, models, options), [snapshot, models, options]);
	const modelRow = rows.find((row) => row.kind === "select" && turnSettingTopic(row) === "model");
	const pending = otherAgents?.pending ?? otherAgents?.started;
	const current = snapshot.harness;

	const agents = useMemo<WheelAgent[]>(() => {
		const split = splitModelChoices(modelRow?.choices ?? [], current, false);
		const choices = [...split.latest, ...split.older];
		const catalogDefault = models.find((model) => model.default && choices.some((choice) => choice.value === model.id))?.id;
		const own: WheelAgent = {
			id: current,
			label: agentName(current),
			models: choices.map((choice) => ({ key: choice.value, label: choice.label, unavailableReason: choice.unavailableReason, starred: catalogDefault ? choice.value === catalogDefault : choice.value === "default" })),
		};
		const others = (otherAgents?.agents ?? []).map((agent): WheelAgent => {
			let built: WheelItem[] | undefined;
			return {
				id: agent.id,
				label: agentName(agent.id, agent.label),
				defaultAlias: AUTOMATIC_MODEL,
				get models() { return built ??= otherAgentItems(otherAgents, agent.id); },
			};
		});
		const all = current && own.models.length ? [own, ...others] : others;
		return [...all].sort((a, b) => priorityOf(a.id) - priorityOf(b.id) || a.label.localeCompare(b.label));
	}, [modelRow, models, current, otherAgents?.agents, otherAgents?.models, otherAgents?.allModels]);

	const chosenAgent = pending?.harness ?? current;
	const chosenModel = pending
		? pending.model ?? defaultModelOf(otherAgents, pending.harness) ?? AUTOMATIC_MODEL
		: modelRow?.choices.find((choice) => choice.selected)?.value;

	const settings = useMemo<WheelSetting[]>(() => rows
		.filter((row) => row !== modelRow && !["model", "effort", "permissions"].includes(turnSettingTopic(row) ?? ""))
		.filter((row) => !((fastOnEffort || pending) && row.kind === "boolean" && turnSettingTopic(row) === "fast"))
		.map((row) => row.kind === "boolean"
			? { id: row.id, label: row.label, kind: "boolean" as const, on: Boolean(row.enabled) }
			: { id: row.id, label: row.label, kind: "select" as const, value: row.value }), [rows, modelRow, fastOnEffort, pending]);

	const latest = useRef({ snapshot, rows, modelRow, pending, otherAgents, onSettings, onOption, agents });
	latest.current = { snapshot, rows, modelRow, pending, otherAgents, onSettings, onOption, agents };

	const write = (row: TurnSettingRow, value: string | boolean) => {
		const { snapshot: snap, onOption: option, onSettings: save } = latest.current;
		const change = turnSettingWrite(snap.settings, row, value);
		void (change.kind === "option" ? option(change.id, change.value) : save(change.settings)).catch(() => {});
	};

	const choose = useCallback((agentId: string, modelKey: string) => {
		const { snapshot: snap, modelRow: row, pending: held, otherAgents: switching, agents: list } = latest.current;
		const model = wheelChoice(list.find((agent) => agent.id === agentId), modelKey);
		if (model?.unavailableReason) return;
		if (agentId === snap.harness) {
			if (held) switching?.onPick(undefined);
			if (row && !row.choices.find((choice) => choice.value === modelKey)?.selected) write(row, modelKey);
			return;
		}
		// A switch to the agent's default stands on its starred model; that is not a pick of that model.
		if (!model || (held?.harness === agentId && (held.model ?? defaultModelOf(switching, agentId) ?? AUTOMATIC_MODEL) === model.key)) return;
		const defaultLabel = switching?.models[agentId]?.defaultLabel;
		switching?.onPick(repickedSwitch({
			harness: agentId,
			model: modelKey === AUTOMATIC_MODEL ? undefined : modelKey,
			modelLabel: modelKey === AUTOMATIC_MODEL ? defaultLabel ?? "Default model" : model.label,
		}, held, switching.fast));
	}, []);

	const toggleSetting = useCallback((id: string) => {
		const row = latest.current.rows.find((item) => item.id === id);
		if (!row) return;
		if (row.kind === "boolean") { write(row, !row.enabled); return; }
		const at = row.choices.findIndex((choice) => choice.selected);
		const next = row.choices[(at + 1) % row.choices.length];
		if (next) write(row, next.value);
	}, []);

	const slider = useEffortSliderSwitch();
	const listsRunning = agents.some((agent) => agent.id === current);
	const requestModels = otherAgents?.requestModels;
	useEffect(() => {
		if (!requestModels) return;
		if (!listsRunning) {
			if (expanded) requestModels();
			return;
		}
		const onOpen = () => { if (slider.isOpen()) requestModels(); };
		onOpen();
		return slider.subscribe(onOpen);
	}, [slider, requestModels, listsRunning, expanded]);
	return {
		agents,
		chosenAgent,
		chosenModel,
		runningAgent: current,
		listsRunning,
		runningModel: modelRow?.choices.find((choice) => choice.selected)?.value,
		settings,
		agentsLocked: Boolean(otherAgents?.disabled),
		slider,
		busy: Boolean(disabled || otherAgents?.started),
		choose,
		toggleSetting,
	};
}

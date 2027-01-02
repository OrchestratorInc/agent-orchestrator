import { useEffect, useEffectEvent, useMemo, useState, type ComponentProps } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { agentModelsQueryOptions } from "../hooks/useAgentModelsQuery";
import { agentLabel } from "../lib/agent-options";
import { composerAgentChoices, listedAgentId, unknownAgentReadiness, type AgentInfo } from "../lib/agent-select-options";
import type { ReviewerModelConfig } from "../lib/reviewer-defaults";
import { KNOWN_REVIEWER_HARNESS_IDS } from "../lib/reviewer-harnesses";
import { switchEffort, type AgentSwitchProps, type PendingAgentSwitch } from "./chat/AgentSwitchPicker";
import { AgentModelField } from "./settings/ProjectAgentRoleControls";
import { TaskModelSelection, type AgentChoice } from "./TaskModelControls";
import { OptionMenuItem } from "./ui/option-menu";

type ReviewerChoice = { harness: string; model: string; mode: string; effort: string };

const REVIEWER_IDS = [...KNOWN_REVIEWER_HARNESS_IDS];
const FALLBACK_REVIEWERS: AgentInfo[] = REVIEWER_IDS.map((id) => unknownAgentReadiness(id, agentLabel(id)));
const NO_CATALOG = { allowCustom: false, customModelEntry: "none", models: [], selectionMode: "catalog" } as const satisfies ComponentProps<typeof TaskModelSelection>["catalog"];
const ignore = () => {};

/**
 * The session's reviewer, chosen in the same picker, from the same agents and model
 * lists, as a new session's agent. Only the reviewer's own rules are added here: which
 * agents can review, and following the default reviewer. An agent picked alone is saved
 * when the menu closes, so looking through agents never restarts a reviewer.
 */
export function ReviewerPicker({
	agents,
	defaultHarness: savedDefaultHarness,
	value: savedValue,
	model,
	mode,
	effort,
	inheritedFor,
	projectId,
	hostId,
	disabled = false,
	ariaLabel,
	menuAlign = "end",
	cloudOrgId,
	isSelectable,
	agentOnly = false,
	onChange,
}: {
	agents?: components["schemas"]["AgentReadinessSnapshot"][];
	/** The agent an empty `value` follows (the project default). */
	defaultHarness: string;
	/** The session's saved reviewer agent; empty follows the project default. */
	value: string;
	/** The session's own reviewer settings; empty means "inherit". */
	model: string;
	mode: string;
	effort: string;
	/** What an empty session field inherits from the project's reviewer for an agent. */
	inheritedFor: (harness: string) => ReviewerModelConfig;
	projectId: string;
	hostId?: string;
	disabled?: boolean;
	ariaLabel: string;
	menuAlign?: AgentSwitchProps["menuAlign"];
	/** A Cloud session's organization, whose models and agent settings the picker uses. */
	cloudOrgId?: string;
	/** Which agents can be picked, in place of the ones a new session can start. */
	isSelectable?: (agent: AgentInfo) => boolean;
	/** Only the agent can be saved (a control plane without reviewer models). */
	agentOnly?: boolean;
	/** Saves the reviewer: an empty agent follows the default, empty settings inherit. */
	onChange: (harness: string, config: ReviewerModelConfig) => void;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const value = listedAgentId(savedValue, agents);
	const defaultHarness = listedAgentId(savedDefaultHarness, agents);
	const saved: ReviewerChoice = { harness: value, model, mode, effort };
	const [draft, setDraft] = useState<ReviewerChoice>();
	const [open, setOpen] = useState(false);
	const chosen = draft ?? saved;
	const harness = chosen.harness || defaultHarness;
	const inherited = inheritedFor(harness);

	const commit = (next: ReviewerChoice) => {
		setDraft(undefined);
		if (disabled) return;
		if (next.harness === value && next.model === model && next.mode === mode && next.effort === effort) return;
		onChange(next.harness === value ? savedValue : next.harness, {
			...(next.model ? { model: next.model } : {}),
			...(next.mode ? { mode: next.mode } : {}),
			...(next.effort ? { effort: next.effort } : {}),
		});
	};
	const saveOnClose = useEffectEvent(() => { if (draft) commit(draft); });
	useEffect(() => { if (!open) saveOnClose(); }, [open]);

	const choices = useMemo(() => {
		const reviewers = agents?.filter((agent) => KNOWN_REVIEWER_HARNESS_IDS.has(agent.id));
		const reasons = { notInstalled: t("agentSwitch.notInstalled"), notSignedIn: t("agentSwitch.notSignedIn"), needsSetup: t("agentSelector.needsSetup"), cannotStart: t("agentSwitch.cannotStart") };
		if (isSelectable && reviewers) {
			return reviewers.map((agent) => ({ id: agent.id, label: agent.label, unavailable: isSelectable(agent) ? undefined : reasons.notSignedIn }));
		}
		return composerAgentChoices({ agents: reviewers?.length ? reviewers : undefined, cloud: false, hostId, chatAgents: REVIEWER_IDS, fallbackAgents: FALLBACK_REVIEWERS, reasons });
	}, [agents, hostId, isSelectable, t]);
	const needsSetup = agents !== undefined && !choices.some((agent) => agent.id === harness && !agent.unavailable);

	const pickAgent = (next: PendingAgentSwitch | undefined) => {
		if (!next) return;
		const picked = next.harness === defaultHarness ? "" : next.harness;
		if (!next.model && next.harness === (value || defaultHarness)) return setDraft(undefined);
		const lists = cloudOrgId ? undefined : queryClient.getQueryData(agentModelsQueryOptions(next.harness, projectId, hostId).queryKey);
		const isMode = lists?.selectionMode === "mode";
		setDraft({
			harness: picked,
			model: isMode ? "" : next.model ?? "",
			mode: isMode ? next.model ?? "" : "",
			effort: switchEffort(next) ?? "",
		});
	};
	const pickSettings = (choice: AgentChoice) => commit({ ...chosen, ...choice });
	const follow = { harness: "", model: "", mode: "", effort: "" };
	const overrides = Boolean(chosen.harness || chosen.model || chosen.mode || chosen.effort);
	const agentSwitch: AgentSwitchProps = {
		projectId,
		hostId,
		cloudOrgId,
		harnessView: cloudOrgId ? "cloud" : undefined,
		agents: choices,
		disabled,
		menuAlign,
		label: `${ariaLabel}: ${agentLabel(harness)}`,
		onPendingChange: pickAgent,
		...(agentOnly ? { endpointCatalogs: Object.fromEntries(choices.map((agent) => [agent.id, { models: [] }])) } : {}),
	};
	const shared = {
		agentId: harness,
		projectId,
		mode: chosen.mode || (chosen.model ? "" : inherited.mode ?? ""),
		effort: chosen.effort || inherited.effort || "",
		onModelChange: ignore,
		onModeChange: ignore,
		onEffortChange: ignore,
		onValidityChange: ignore,
		agentSwitch,
		onChoice: pickSettings,
		onClearEffort: chosen.effort ? () => pickSettings({ effort: "" }) : undefined,
		onPickerOpenChange: setOpen,
		mark: needsSetup ? <span className="shrink-0 text-muted-foreground">{t("agentSelector.needsSetup")}</span> : undefined,
		pickerExtras: overrides ? (
			<OptionMenuItem disabled={disabled} className="text-xs text-foreground" onSelect={() => commit(follow)}>
				{t("inspector.review.useDefaultReviewer")}
				<span className="ml-auto shrink-0 pl-3 text-muted-foreground">{agentLabel(defaultHarness)}</span>
			</OptionMenuItem>
		) : undefined,
	};
	const shownModel = chosen.model || (chosen.mode ? "" : inherited.model ?? "");
	return agentOnly
		? <TaskModelSelection {...shared} id="reviewer-model" agentLabel={harness} fetching={false} catalog={NO_CATALOG} value="" disabled={disabled} />
		: <AgentModelField {...shared} role="reviewer" variant="task" hostId={hostId} cloudOrgId={cloudOrgId} model={shownModel} />;
}

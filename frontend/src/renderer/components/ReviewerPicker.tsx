import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { agentModelsQueryOptions, type AgentModelCatalog } from "../hooks/useAgentModelsQuery";
import { useCloudAgentCatalogOptions } from "../hooks/useCloudModelCatalog";
import { useAgentManagementMenu } from "../hooks/useAgentManagementMenu";
import { useOfferedModels } from "../hooks/useOfferedModels";
import { agentModelDisplayLabel, isConcreteModelID, modelChoiceLabel } from "../lib/agent-model-choices";
import { agentLabel } from "../lib/agent-options";
import { buildRankedAgentOptions, isLaunchableAgent, isReadyAgent, listedAgentId, unknownAgentReadiness, type AgentInfo } from "../lib/agent-select-options";
import { KNOWN_REVIEWER_HARNESS_IDS } from "../lib/reviewer-harnesses";
import { collapseModelVariants, findModelVariant, pickModelVariant } from "../lib/model-variants";
import { cn } from "../lib/utils";
import { CHAT_PICKER_DIVIDER, CHAT_PICKER_SUB_CLASS, CHAT_PICKER_TRIGGER_CLASS } from "./chat/AgentSwitchPicker";
import { ModelMenuChoices } from "./chat/ModelMenuChoices";
import { ProviderMark } from "./chat/ProviderMark";
import { REVIEWER_AGENT_PRIORITY_RANK } from "./ReviewerSelect";
import { effortDisplayLabel, EffortMenuItems } from "./settings/EffortPicker";
import {
	OptionMenu,
	OptionMenuContent,
	OptionMenuItem,
	OptionMenuSub,
	OptionMenuSubContent,
	OptionMenuSubTrigger,
	OptionMenuTrigger,
} from "./ui/option-menu";

export type ReviewerModelConfig = { model?: string; mode?: string; effort?: string };

/**
 * The session's reviewer, picked the way the chat box picks a session's agent:
 * one pill (the agent's mark, model, and effort) opening one menu with model
 * search and Agent, Model, and Effort rows that open to the side. Unlike the
 * chat menu, a pick applies at once (there is no switch to confirm), the agents
 * are the reviewer agents, and chat-only settings are left out.
 */
export function ReviewerPicker({
	agents,
	defaultHarness: savedDefaultHarness,
	value: savedValue,
	model,
	mode,
	effort,
	inherited = {},
	projectId,
	hostId,
	disabled = false,
	ariaLabel,
	cloudOrgId,
	isSelectable,
	agentOnly = false,
	onAgentChange,
	onConfigChange,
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
	/** What an empty session field inherits from the project's reviewer for this agent. */
	inherited?: ReviewerModelConfig;
	projectId: string;
	hostId?: string;
	disabled?: boolean;
	ariaLabel: string;
	/**
	 * A Cloud session's organization: the models are the ones Cloud lists for the
	 * agent there (as the chat box's for a Cloud task), and Manage agents opens
	 * the Cloud agents.
	 */
	cloudOrgId?: string;
	/** Which agents can be picked, in place of the default (ready, or launchable on a host). */
	isSelectable?: (agent: AgentInfo) => boolean;
	/** Only the agent can be saved (a control plane without reviewer models): no Model or Effort rows. */
	agentOnly?: boolean;
	/** Saves a new reviewer agent, with its model and effort reset. */
	onAgentChange: (harness: string) => void;
	/** Saves the session's model, mode, and effort for the current agent. */
	onConfigChange: (config: ReviewerModelConfig) => void;
}) {
	const { t } = useTranslation();
	const value = listedAgentId(savedValue, agents);
	const defaultHarness = listedAgentId(savedDefaultHarness, agents);
	const [open, setOpen] = useState(false);
	const harness = value || defaultHarness;

	// The reviewer agents, ranked as in Project Settings' reviewer picker.
	const fallbackAgents: AgentInfo[] = [...KNOWN_REVIEWER_HARNESS_IDS].map((id) => unknownAgentReadiness(id, agentLabel(id)));
	const supported = (agents ?? fallbackAgents).filter((agent) => KNOWN_REVIEWER_HARNESS_IDS.has(agent.id));
	const ranked = buildRankedAgentOptions({
		agents: supported.length > 0 ? supported : fallbackAgents,
		priorityRank: REVIEWER_AGENT_PRIORITY_RANK,
		fallbackAgents,
	});
	const harnessLabel = agentLabel(harness);
	const selectable = isSelectable ?? (hostId ? isLaunchableAgent : isReadyAgent);
	// A caller's own rule also applies to the default agent (a Cloud owner may not be signed in to it).
	const defaultAgent = ranked.find((agent) => agent.id === defaultHarness);
	const defaultBlocked = Boolean(isSelectable && agents !== undefined && (!defaultAgent || !isSelectable(defaultAgent)));
	const otherAgents = ranked.filter((agent) => agent.id !== defaultHarness && (agents === undefined || selectable(agent)));
	const needsSetup = agents !== undefined && !ranked.some((agent) => agent.id === harness && selectable(agent));
	const management = useAgentManagementMenu(needsSetup ? harness : undefined, hostId, cloudOrgId ? "cloud" : undefined);

	// Cloud's list for a Cloud session's agent, else this computer's (as the chat box picks).
	const cloudCatalogOptions = useCloudAgentCatalogOptions(cloudOrgId);
	const catalogQuery = useQuery({
		...((cloudCatalogOptions(harness) ?? agentModelsQueryOptions(harness, projectId, hostId)) as ReturnType<typeof agentModelsQueryOptions>),
		enabled: !agentOnly,
	});
	// An agent-only picker offers no models, even with a list another picker cached under the same key.
	const catalog = agentOnly ? undefined : catalogQuery.data;
	const { models: offered } = useOfferedModels(harness, catalog?.models, { hostId, keep: [model, mode, harness === "agy" ? inherited.model : undefined] });
	const isMode = catalog?.selectionMode === "mode";
	const concreteModels = offered
		.filter((item) => isConcreteModelID(item.id))
		// The catalog's reason a model cannot run here (such as an old agent version) keeps it from being picked.
		.map((item) => ({ id: item.id, label: agentModelDisplayLabel(harness, modelChoiceLabel(item)), unavailableReason: item.unavailableReason, efforts: item.efforts, defaultEffort: item.defaultEffort }));
	const defaultID = defaultModelID(catalog);
	const listedFamilies = harness === "agy" ? collapseModelVariants(concreteModels) : undefined;
	const families = listedFamilies?.map((family) => ({
		...family,
		variants: family.variants.filter((variant) => !concreteModels.find((item) => item.id === variant.source)?.unavailableReason),
	}));
	const rows = families?.map((family) => ({
		id: family.id,
		label: family.label,
		unavailableReason: family.variants.length ? undefined : concreteModels.find((item) => item.id === family.defaultVariant.source)?.unavailableReason,
	})) ?? concreteModels;

	// The daemon fills an empty session field from the project's reviewer for this
	// agent, so show what the reviewer will actually run with.
	const shownModel = model || (mode ? "" : inherited.model ?? "");
	const shownMode = mode || (model ? "" : inherited.mode ?? "");
	const inheritedEffort = inherited.effort ?? "";
	const runsWith = shownMode || shownModel || defaultID;
	const selected = listedFamilies && findModelVariant(listedFamilies, runsWith);
	const family = families?.find((entry) => entry.id === selected?.family.id);
	const selectedID = selected?.family.id ?? runsWith;
	const defaultSelectedID = listedFamilies ? findModelVariant(listedFamilies, defaultID)?.family.id : defaultID;
	const runsWithLabel = rows.find((row) => row.id === selectedID)?.label || runsWith;
	const shownEffort = listedFamilies ? selected?.variant.effort ?? "" : effort || inheritedEffort;

	// Effort belongs to the model the reviewer runs with.
	const effortModel = catalogModel(catalog, runsWith);
	const levels = family ? family.efforts.filter((level) => family.variants.some((variant) => variant.effort === level))
		: listedFamilies ? [] : effortModel?.efforts ?? [];
	const choices = levels.filter((level) => level && level.toLowerCase() !== "default").map((level) => ({ value: level }));
	const reportedDefault = effortModel?.defaultEffort?.trim().toLowerCase();
	// Saving an empty effort means "inherit". With nothing inherited that is the
	// model's default, so picking the reported default clears the override. When
	// the project sets an effort, every level is saved as picked, or the model's
	// default could never be chosen; Clear effort then goes back to the project's.
	const needsClear = !listedFamilies && effort !== "" && (inheritedEffort !== ""
		|| (choices.some((choice) => choice.value === effort) && !choices.some((choice) => choice.value.toLowerCase() === reportedDefault)));
	const effortLabel = effortDisplayLabel({ value: shownEffort, choices, followLabel: t("agentSwitch.defaultModel"), t, defaultEffort: effortModel?.defaultEffort });

	const save = (next: { model: string; mode: string; effort: string }) => onConfigChange({
		...(next.model ? { model: next.model } : {}),
		...(next.mode ? { mode: next.mode } : {}),
		...(next.effort ? { effort: next.effort } : {}),
	});
	// A picked model or mode is saved by name, even the catalog default, so it holds
	// over a project-level choice; "Use agent model" is the way back.
	const pickModel = (id: string) => {
		if (disabled) return;
		if (families) {
			if (!id) return save({ model: "", mode: "", effort: "" });
			const target = families.find((entry) => entry.id === id);
			if (target?.variants.length) save({ model: pickModelVariant(target, { effort: selected?.variant.effort ?? target.defaultVariant.effort }).id, mode: "", effort: "" });
			return;
		}
		// Check the effort against the model the run will use: an empty id inherits
		// the project's reviewer model, and only then the catalog default.
		const target = catalogModel(catalog, id || (isMode ? inherited.mode : inherited.model) || defaultID);
		const offers = (level: string) => Boolean(target?.efforts?.includes(level));
		let kept = effort && offers(effort) ? effort : "";
		// An empty effort inherits the project's. If the new model does not offer
		// that level, name the model's own default so the run gets a level it can use.
		if (!kept && inheritedEffort && target?.efforts && !offers(inheritedEffort) && target.defaultEffort && offers(target.defaultEffort)) {
			kept = target.defaultEffort;
		}
		save({ model: isMode ? "" : id, mode: isMode ? id : "", effort: kept });
	};
	const pickEffort = (level: string) => {
		if (disabled) return;
		if (listedFamilies) {
			if (family && choices.some((choice) => choice.value === level)) {
				save({ model: pickModelVariant(family, { effort: level }).id, mode: "", effort: "" });
			}
			return;
		}
		save({ model, mode, effort: level });
	};
	// Picking the reviewer already saved changes nothing: saving it again would
	// drop its model, effort, and hidden settings.
	const pickAgent = (next: string) => {
		if (!disabled && next !== value) onAgentChange(next);
	};
	// The lock (a review running, auto-review on, a save in flight) also shuts a
	// menu that is already open, so it cannot start a second change.
	useEffect(() => {
		if (disabled) setOpen(false);
	}, [disabled]);

	const defaultHarnessLabel = defaultAgent?.label || agentLabel(defaultHarness);
	const modelRow = (row: { id: string; label: string; unavailableReason?: string }, optionId?: string, searchActive?: boolean) => (
		<OptionMenuItem
			key={row.id}
			id={optionId}
			active={row.id === selectedID}
			searchActive={searchActive}
			radio
			disabled={Boolean(row.unavailableReason)}
			onSelect={() => pickModel(row.id)}
			className="text-xs text-foreground"
		>
			{/* As in the chat model menu: the reason sits under the name. */}
			{row.unavailableReason ? (
				<span className="min-w-0">
					<span className="block truncate text-muted-foreground">{row.label}</span>
					<span className="block whitespace-normal text-caption text-muted-foreground">{row.unavailableReason}</span>
				</span>
			) : <span className="min-w-0 truncate">{row.label}</span>}
			{row.id === defaultSelectedID ? <span className="ml-2 shrink-0 text-caption text-passive">{t("agentSwitch.defaultModel")}</span> : null}
		</OptionMenuItem>
	);

	// aria-label replaces the pill's text, so it names what the pill shows.
	const accessibleName = [
		`${ariaLabel}: ${harnessLabel}`,
		runsWithLabel,
		shownEffort ? effortLabel : "",
		needsSetup ? t("agentSelector.needsSetup") : "",
	].filter(Boolean).join(", ");
	return (
		<OptionMenu open={open} onOpenChange={(next) => setOpen(next && !disabled)} modal={false}>
			<OptionMenuTrigger
				variant="ghost"
				ref={management.triggerRef}
				disabled={disabled}
				aria-label={accessibleName}
				title={accessibleName}
				className={cn(CHAT_PICKER_TRIGGER_CLASS, "ml-auto min-w-0 max-w-full")}
				showCaret={false}
			>
				<ProviderMark provider={harness} className="size-icon-sm" />
				{/* The agent's name is read out and searchable; the mark shows it. */}
				<span className="sr-only">{harnessLabel}</span>
				<span className="min-w-0 max-w-[28ch] truncate">{runsWithLabel || harnessLabel}</span>
				{shownEffort ? <span className="shrink-0 text-muted-foreground">{effortLabel}</span> : null}
				{needsSetup ? <span className="shrink-0 text-muted-foreground">{t("agentSelector.needsSetup")}</span> : null}
			</OptionMenuTrigger>
			<OptionMenuContent align="end" steady className="w-64 text-label!" onCloseAutoFocus={management.onCloseAutoFocus}>
				<ModelMenuChoices models={rows} selectedId={selectedID} searchable searchPlaceholder={t("settings.models.searchPlaceholder")}>
					{(matches, searchActiveID, optionID, query) => query ? matches.map((row) => modelRow(row, optionID?.(row.id), row.id === searchActiveID)) : (
						<>
							<OptionMenuSub closeOnSelect>
								<OptionMenuSubTrigger label={t("agentSwitch.agent")} value={harnessLabel} />
								<OptionMenuSubContent scrollable className={CHAT_PICKER_SUB_CLASS}>
									<div className="model-menu-scroll max-h-[calc(var(--size-select-menu-max)-var(--space-2)*2)] overflow-y-auto overscroll-contain">
										{/* The project default comes first: picking it follows the project. */}
										<OptionMenuItem active={value === ""} radio disabled={defaultBlocked} onSelect={() => pickAgent("")} className="text-xs text-foreground">
											<ProviderMark provider={defaultHarness} className="mr-2 size-icon-sm" />
											<span className="min-w-0 truncate">{defaultHarnessLabel}</span>
											<span className="ml-auto shrink-0 pl-3 text-muted-foreground">{t("agentSwitch.defaultModel")}</span>
										</OptionMenuItem>
										{otherAgents.map((agent) => (
											<OptionMenuItem
												key={agent.id}
												active={agent.id === value}
												radio
												// A caller's own rule decides what can be picked (a Cloud agent installs after).
												disabled={isSelectable ? !isSelectable(agent) : agent.disabled}
												onSelect={() => pickAgent(agent.id)}
												className="text-xs text-foreground"
											>
												<ProviderMark provider={agent.id} className="mr-2 size-icon-sm" />
												<span className="min-w-0 truncate">{agent.label}</span>
												{agent.status ? <span className="ml-auto shrink-0 pl-3 text-muted-foreground">{agent.status}</span> : null}
											</OptionMenuItem>
										))}
									</div>
									{/* Settings open once the whole menu has closed, and a pick here only closes this side list. */}
								<OptionMenuItem
									className={cn(CHAT_PICKER_DIVIDER, "text-xs text-foreground")}
									onSelect={() => {
										management.requestManagement();
										setOpen(false);
									}}
								>
										{t("agentSelector.manage")}
									</OptionMenuItem>
								</OptionMenuSubContent>
							</OptionMenuSub>
							{/* A saved model can be cleared even when the list did not load. */}
							{rows.length > 0 || model || mode ? (
								<OptionMenuSub closeOnSelect>
									<OptionMenuSubTrigger label={t(isMode ? "settings.cloudProject.mode" : "agentSwitch.model")} value={runsWithLabel} />
									<OptionMenuSubContent scrollable className={CHAT_PICKER_SUB_CLASS}>
										<div className="model-menu-scroll max-h-[calc(var(--size-select-menu-max)-var(--space-2)*2)] overflow-y-auto overscroll-contain">
											{model || mode ? (
												<OptionMenuItem onSelect={() => pickModel("")} className="text-xs text-foreground">
													{t(isMode ? "settings.models.useAgentMode" : "settings.models.useAgentModel")}
												</OptionMenuItem>
											) : null}
											{rows.map((row) => modelRow(row))}
										</div>
									</OptionMenuSubContent>
								</OptionMenuSub>
							) : catalogQuery.isFetching ? (
								<OptionMenuItem disabled className="text-xs text-muted-foreground">{t("settings.models.loading")}</OptionMenuItem>
							) : null}
							{choices.length > 0 || shownEffort ? (
								<OptionMenuSub closeOnSelect>
									<OptionMenuSubTrigger label={t("agentSwitch.effort")} value={effortLabel} />
									<OptionMenuSubContent className={CHAT_PICKER_SUB_CLASS}>
										<EffortMenuItems
											value={shownEffort}
											defaultValue={listedFamilies || inheritedEffort ? null : ""}
											choices={choices}
											defaultEffort={effortModel?.defaultEffort}
											availability={!listedFamilies && effortModel?.efforts === undefined ? "unknown" : choices.length > 0 ? "supported" : "unsupported"}
											compact
											onChange={pickEffort}
										/>
										{needsClear ? (
											<OptionMenuItem className={cn(CHAT_PICKER_DIVIDER, "text-xs text-foreground")} onSelect={() => pickEffort("")}>
												{t("settings.models.clearEffort")}
											</OptionMenuItem>
										) : null}
									</OptionMenuSubContent>
								</OptionMenuSub>
							) : null}
						</>
					)}
				</ModelMenuChoices>
			</OptionMenuContent>
		</OptionMenu>
	);
}

function defaultModelID(catalog: AgentModelCatalog | undefined): string {
	return catalog?.models?.find((item) => item.isDefault && isConcreteModelID(item.id))?.id ?? "";
}

function catalogModel(catalog: AgentModelCatalog | undefined, id: string) {
	return id ? catalog?.models?.find((item) => item.id === id) : undefined;
}

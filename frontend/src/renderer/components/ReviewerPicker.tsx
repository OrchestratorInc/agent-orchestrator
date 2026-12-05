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
import { buildRankedAgentOptions, isLaunchableAgent, isReadyAgent, unknownAgentReadiness, type AgentInfo } from "../lib/agent-select-options";
import { KNOWN_REVIEWER_HARNESS_IDS } from "../lib/reviewer-harnesses";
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
	defaultHarness,
	value,
	model,
	mode,
	effort,
	inherited = {},
	projectId,
	hostId,
	disabled = false,
	ariaLabel,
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
	/** Saves a new reviewer agent, with its model and effort reset. */
	onAgentChange: (harness: string) => void;
	/** Saves the session's model, mode, and effort for the current agent. */
	onConfigChange: (config: ReviewerModelConfig) => void;
}) {
	const { t } = useTranslation();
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
	const selectable = hostId ? isLaunchableAgent : isReadyAgent;
	const otherAgents = ranked.filter((agent) => agent.id !== defaultHarness && (agents === undefined || selectable(agent)));
	const needsSetup = agents !== undefined && !ranked.some((agent) => agent.id === harness && selectable(agent));
	const management = useAgentManagementMenu(needsSetup ? harness : undefined, hostId);

	const catalogQuery = useQuery(agentModelsQueryOptions(harness, projectId, hostId));
	const catalog = catalogQuery.data;
	const { models: offered } = useOfferedModels(harness, catalog?.models, { hostId, keep: [model, mode] });
	const rows = reviewerModelRows(harness, offered);
	const choices = useReviewerModelChoices({ catalog, rows, model, mode, effort, inherited, disabled, onConfigChange });
	const { runsWith, runsWithLabel, shownEffort, effortLabel } = choices;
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

	const defaultHarnessLabel = ranked.find((agent) => agent.id === defaultHarness)?.label || agentLabel(defaultHarness);
	return (
		<OptionMenu open={open} onOpenChange={(next) => setOpen(next && !disabled)} modal={false}>
			<OptionMenuTrigger
				variant="ghost"
				ref={management.triggerRef}
				disabled={disabled}
				aria-label={ariaLabel}
				title={ariaLabel}
				className={cn(CHAT_PICKER_TRIGGER_CLASS, "ml-auto min-w-0 max-w-full")}
				showCaret={false}
			>
				<ProviderMark provider={harness} className="size-3.5" />
				{/* The agent's name is read out and searchable; the mark shows it. */}
				<span className="sr-only">{agentLabel(harness)}</span>
				<span className="min-w-0 max-w-[28ch] truncate">{runsWithLabel || agentLabel(harness)}</span>
				{shownEffort ? <span className="shrink-0 text-muted-foreground">{effortLabel}</span> : null}
				{needsSetup ? <span className="shrink-0 text-muted-foreground">{t("agentSelector.needsSetup")}</span> : null}
			</OptionMenuTrigger>
			<OptionMenuContent align="end" steady className="chat-settings-menu w-64 text-label!" onCloseAutoFocus={management.onCloseAutoFocus}>
				<ModelMenuChoices models={rows} selectedId={runsWith} searchable searchPlaceholder={t("settings.models.searchPlaceholder")}>
					{(matches, searchActiveID, optionID, query) => query ? matches.map((row) => <ReviewerModelItem key={row.id} row={row} choices={choices} optionId={optionID?.(row.id)} searchActive={row.id === searchActiveID} />) : (
						<>
							<OptionMenuSub closeOnSelect>
								<OptionMenuSubTrigger label={t("agentSwitch.agent")} value={agentLabel(harness)} />
								<OptionMenuSubContent scrollable className={CHAT_PICKER_SUB_CLASS}>
									<div className="model-menu-scroll max-h-[calc(var(--size-select-menu-max)-var(--space-2)*2)] overflow-y-auto overscroll-contain">
										{/* The project default comes first: picking it follows the project. */}
										<OptionMenuItem active={value === ""} radio onSelect={() => pickAgent("")} className="text-xs text-foreground">
											<ProviderMark provider={defaultHarness} className="mr-2 size-3.5" />
											<span className="min-w-0 truncate">{defaultHarnessLabel}</span>
											<span className="ml-auto shrink-0 pl-3 text-muted-foreground">{t("agentSwitch.defaultModel")}</span>
										</OptionMenuItem>
										{otherAgents.map((agent) => (
											<OptionMenuItem
												key={agent.id}
												active={agent.id === value}
												radio
												disabled={agent.disabled}
												onSelect={() => pickAgent(agent.id)}
												className="text-xs text-foreground"
											>
												<ProviderMark provider={agent.id} className="mr-2 size-3.5" />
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
							<ReviewerModelSubmenus rows={rows} model={model} mode={mode} loading={catalogQuery.isFetching} choices={choices} />
						</>
					)}
				</ModelMenuChoices>
			</OptionMenuContent>
		</OptionMenu>
	);
}

type ReviewerModelRow = { id: string; label: string; unavailableReason?: string };

/** A catalog's concrete models as reviewer menu rows, labelled for the agent. */
function reviewerModelRows(harness: string, models: Array<Parameters<typeof modelChoiceLabel>[0] & { id: string; unavailableReason?: string }>): ReviewerModelRow[] {
	return models
		.filter((item) => isConcreteModelID(item.id))
		// The catalog's reason a model cannot run here (such as an old agent version) keeps it from being picked.
		.map((item) => ({ id: item.id, label: agentModelDisplayLabel(harness, modelChoiceLabel(item)), unavailableReason: item.unavailableReason }));
}

type ReviewerModelChoices = ReturnType<typeof useReviewerModelChoices>;

/**
 * The reviewer's model and effort, as a local and a Cloud reviewer pick them:
 * what the reviewer runs with now (its own pick, else what it inherits, else the
 * catalog default), the effort levels that model offers, and the picks that save
 * a new model or effort.
 */
function useReviewerModelChoices({
	catalog,
	rows,
	model,
	mode,
	effort,
	inherited,
	disabled,
	onConfigChange,
}: {
	catalog: AgentModelCatalog | undefined;
	rows: ReviewerModelRow[];
	model: string;
	mode: string;
	effort: string;
	inherited: ReviewerModelConfig;
	disabled: boolean;
	onConfigChange: (config: ReviewerModelConfig) => void;
}) {
	const { t } = useTranslation();
	const isMode = catalog?.selectionMode === "mode";
	const defaultID = defaultModelID(catalog);

	// An empty session field is filled from the project's reviewer for this agent,
	// so show what the reviewer will actually run with.
	const shownModel = model || (mode ? "" : inherited.model ?? "");
	const shownMode = mode || (model ? "" : inherited.mode ?? "");
	const inheritedEffort = inherited.effort ?? "";
	const shownEffort = effort || inheritedEffort;
	const runsWith = shownMode || shownModel || defaultID;
	const runsWithLabel = rows.find((row) => row.id === runsWith)?.label || runsWith;

	// Effort belongs to the model the reviewer runs with.
	const effortModel = catalogModel(catalog, runsWith);
	const effortChoices = (effortModel?.efforts ?? []).filter((level) => level && level.toLowerCase() !== "default").map((level) => ({ value: level }));
	const reportedDefault = effortModel?.defaultEffort?.trim().toLowerCase();
	// Saving an empty effort means "inherit". With nothing inherited that is the
	// model's default, so picking the reported default clears the override. When
	// the project sets an effort, every level is saved as picked, or the model's
	// default could never be chosen; Clear effort then goes back to the project's.
	const needsClear = effort !== "" && (inheritedEffort !== ""
		|| (effortChoices.some((choice) => choice.value === effort) && !effortChoices.some((choice) => choice.value.toLowerCase() === reportedDefault)));
	const effortLabel = effortDisplayLabel({ value: shownEffort, choices: effortChoices, followLabel: t("agentSwitch.defaultModel"), t, defaultEffort: effortModel?.defaultEffort });

	const save = (next: { model: string; mode: string; effort: string }) => onConfigChange({
		...(next.model ? { model: next.model } : {}),
		...(next.mode ? { mode: next.mode } : {}),
		...(next.effort ? { effort: next.effort } : {}),
	});
	// A picked model or mode is saved by name, even the catalog default, so it holds
	// over a project-level choice; "Use agent model" is the way back.
	const pickModel = (id: string) => {
		if (disabled) return;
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
		if (!disabled) save({ model, mode, effort: level });
	};
	return { isMode, defaultID, runsWith, runsWithLabel, shownEffort, inheritedEffort, effortModel, effortChoices, needsClear, effortLabel, pickModel, pickEffort };
}

/** One model in the reviewer menu, with the reason it cannot run under its name. */
function ReviewerModelItem({ row, choices, optionId, searchActive }: {
	row: ReviewerModelRow;
	choices: ReviewerModelChoices;
	optionId?: string;
	searchActive?: boolean;
}) {
	const { t } = useTranslation();
	return (
		<OptionMenuItem
			id={optionId}
			active={row.id === choices.runsWith}
			searchActive={searchActive}
			radio
			disabled={Boolean(row.unavailableReason)}
			onSelect={() => choices.pickModel(row.id)}
			className="text-xs text-foreground"
		>
			{/* As in the chat model menu: the reason sits under the name. */}
			{row.unavailableReason ? (
				<span className="min-w-0">
					<span className="block truncate">{row.label}</span>
					<span className="block whitespace-normal text-micro text-muted-foreground">{row.unavailableReason}</span>
				</span>
			) : <span className="min-w-0 truncate">{row.label}</span>}
			{row.id === choices.defaultID ? <span className="ml-2 shrink-0 text-micro text-muted-foreground/70">{t("agentSwitch.defaultModel")}</span> : null}
		</OptionMenuItem>
	);
}

/** The reviewer menu's Model and Effort rows, each opening to the side. */
function ReviewerModelSubmenus({ rows, model, mode, loading, choices }: {
	rows: ReviewerModelRow[];
	model: string;
	mode: string;
	loading: boolean;
	choices: ReviewerModelChoices;
}) {
	const { t } = useTranslation();
	const { isMode, effortChoices, effortModel, shownEffort, inheritedEffort, needsClear } = choices;
	return (
		<>
			{rows.length > 0 ? (
				<OptionMenuSub closeOnSelect>
					<OptionMenuSubTrigger label={t(isMode ? "settings.cloudProject.mode" : "agentSwitch.model")} value={choices.runsWithLabel} />
					<OptionMenuSubContent scrollable className={CHAT_PICKER_SUB_CLASS}>
						<div className="model-menu-scroll max-h-[calc(var(--size-select-menu-max)-var(--space-2)*2)] overflow-y-auto overscroll-contain">
							{model || mode ? (
								<OptionMenuItem onSelect={() => choices.pickModel("")} className="text-xs text-foreground">
									{t(isMode ? "settings.models.useAgentMode" : "settings.models.useAgentModel")}
								</OptionMenuItem>
							) : null}
							{rows.map((row) => <ReviewerModelItem key={row.id} row={row} choices={choices} />)}
						</div>
					</OptionMenuSubContent>
				</OptionMenuSub>
			) : loading ? (
				<OptionMenuItem disabled className="text-xs text-muted-foreground">{t("settings.models.loading")}</OptionMenuItem>
			) : null}
			{effortChoices.length > 0 || shownEffort ? (
				<OptionMenuSub closeOnSelect>
					<OptionMenuSubTrigger label={t("agentSwitch.effort")} value={choices.effortLabel} />
					<OptionMenuSubContent className={CHAT_PICKER_SUB_CLASS}>
						<EffortMenuItems
							value={shownEffort}
							defaultValue={inheritedEffort ? null : ""}
							choices={effortChoices}
							defaultEffort={effortModel?.defaultEffort}
							availability={effortModel?.efforts === undefined ? "unknown" : effortChoices.length > 0 ? "supported" : "unsupported"}
							compact
							onChange={choices.pickEffort}
						/>
						{needsClear ? (
							<OptionMenuItem className={cn(CHAT_PICKER_DIVIDER, "text-xs text-foreground")} onSelect={() => choices.pickEffort("")}>
								{t("settings.models.clearEffort")}
							</OptionMenuItem>
						) : null}
					</OptionMenuSubContent>
				</OptionMenuSub>
			) : null}
		</>
	);
}

/** The reviewer agents AO Cloud can run. */
const CLOUD_REVIEWER_HARNESSES = ["claude-code", "codex", "cursor"];

/**
 * A Cloud session's reviewer in the same pill and menu as ReviewerPicker: model
 * search and Agent, Model, and Effort rows. The agents are the ones the owner is
 * signed in to (marking one not installed yet), and the models are the ones
 * Cloud reports for the agent in this organization.
 */
type CloudReviewerPickerProps = {
	/** The session's organization, whose Cloud model lists the menu offers. */
	orgId?: string;
	value: string;
	/** The session's own reviewer model and effort; empty inherits. */
	model?: string;
	effort?: string;
	/** What an empty model or effort runs with, as the control plane reports it. */
	inherited?: ReviewerModelConfig;
	/** Agents with a credential connected for the session owner. */
	credentialHarnesses: string[];
	/**
	 * The worker's own agent. With no credentials listed the review gate still
	 * runs it, so it does not show as needing setup either.
	 */
	workerHarness?: string;
	/** The session runtime's report of each agent binary; empty until it answers. */
	harnessStatuses: Array<{ harness: string; status: string }>;
	disabled?: boolean;
	ariaLabel: string;
	/** Saves a new reviewer agent, with its model and effort reset. */
	onAgentChange: (harness: string) => void;
	/** Saves the session's reviewer model and effort for the current agent. Without it the menu lists only agents. */
	onConfigChange?: (config: ReviewerModelConfig) => void;
};

export function CloudReviewerPicker(props: CloudReviewerPickerProps) {
	// Only a picker with Model and Effort rows reads Cloud's model list.
	return props.onConfigChange && props.orgId && props.value
		? <CloudReviewerPickerWithModels {...props} orgId={props.orgId} />
		: <CloudReviewerMenu {...props} catalog={undefined} catalogLoading={false} />;
}

function CloudReviewerPickerWithModels(props: CloudReviewerPickerProps & { orgId: string }) {
	const catalogOptions = useCloudAgentCatalogOptions(props.orgId)(props.value);
	// For an agent Cloud lists no models for there is no list; the placeholder query never runs.
	const catalogQuery = useQuery({
		...((catalogOptions ?? agentModelsQueryOptions(props.value, "")) as ReturnType<typeof agentModelsQueryOptions>),
		enabled: catalogOptions !== undefined,
	});
	return <CloudReviewerMenu {...props} catalog={catalogOptions ? catalogQuery.data : undefined} catalogLoading={catalogOptions !== undefined && catalogQuery.isFetching} />;
}

function CloudReviewerMenu({
	orgId,
	value,
	model = "",
	effort = "",
	inherited = {},
	credentialHarnesses,
	workerHarness = "",
	harnessStatuses,
	disabled = false,
	ariaLabel,
	onAgentChange,
	onConfigChange,
	catalog,
	catalogLoading,
}: CloudReviewerPickerProps & {
	catalog: AgentModelCatalog | undefined;
	catalogLoading: boolean;
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	useEffect(() => {
		if (disabled) setOpen(false);
	}, [disabled]);
	const credentialed = (harness: string) => credentialHarnesses.includes(harness) ||
		(credentialHarnesses.length === 0 && harness === workerHarness);
	// Only agents the owner is signed in to are offered.
	const offered = CLOUD_REVIEWER_HARNESSES.filter(credentialed);
	const statusFor = (harness: string) => {
		// The saved reviewer can still lack a credential, such as one removed since.
		if (!credentialed(harness)) return t("agentSelector.needsSetup");
		const installed = harnessStatuses.find((entry) => entry.harness === harness);
		return installed && installed.status !== "ready" ? t("agentSwitch.notInstalled") : "";
	};
	const status = value ? statusFor(value) : "";

	// The session's own pick stays listed even if Cloud's list no longer has it.
	const listed = catalog?.models ?? [];
	const rows = reviewerModelRows(value, model && !listed.some((item) => item.id === model)
		? [...listed, { id: model, label: model }]
		: listed);
	const choices = useReviewerModelChoices({
		catalog,
		rows,
		model,
		mode: "",
		effort,
		inherited,
		disabled,
		onConfigChange: (config) => onConfigChange?.(config),
	});
	const showsModel = Boolean(onConfigChange && orgId && value && (rows.length > 0 || catalogLoading));
	const runsWithLabel = showsModel ? choices.runsWithLabel : "";
	// aria-label replaces the pill's text, so it carries the agent, model and status too.
	const accessibleName = value
		? [`${ariaLabel}: ${agentLabel(value)}`, runsWithLabel, choices.shownEffort ? choices.effortLabel : "", status].filter(Boolean).join(", ")
		: ariaLabel;
	const pickAgent = (harness: string) => {
		if (!disabled && harness !== value) onAgentChange(harness);
	};
	const agentItems = (
		<>
			{offered.length === 0 ? (
				<OptionMenuItem disabled className="text-xs text-muted-foreground">{t("agentSelector.noneReady")}</OptionMenuItem>
			) : null}
			{offered.map((harness) => {
				const itemStatus = statusFor(harness);
				return (
					<OptionMenuItem
						key={harness}
						active={harness === value}
						radio
						onSelect={() => pickAgent(harness)}
						className="text-xs text-foreground"
					>
						<ProviderMark provider={harness} className="mr-2 size-3.5" />
						<span className="min-w-0 truncate">{agentLabel(harness)}</span>
						{itemStatus ? <span className="ml-auto shrink-0 pl-3 text-muted-foreground">{itemStatus}</span> : null}
					</OptionMenuItem>
				);
			})}
		</>
	);

	return (
		<OptionMenu open={open} onOpenChange={(next) => setOpen(next && !disabled)} modal={false}>
			<OptionMenuTrigger
				variant="ghost"
				disabled={disabled}
				aria-label={accessibleName}
				title={accessibleName}
				className={cn(CHAT_PICKER_TRIGGER_CLASS, "ml-auto min-w-0 max-w-full")}
				showCaret={false}
			>
				{value ? <ProviderMark provider={value} className="size-3.5" /> : null}
				<span className="min-w-0 max-w-[28ch] truncate">{value ? runsWithLabel || agentLabel(value) : ariaLabel}</span>
				{showsModel && choices.shownEffort ? <span className="shrink-0 text-muted-foreground">{choices.effortLabel}</span> : null}
				{status ? <span className="shrink-0 text-muted-foreground">{status}</span> : null}
			</OptionMenuTrigger>
			<OptionMenuContent align="end" steady className="chat-settings-menu w-64 text-label!">
				{onConfigChange && orgId && value ? (
					<ModelMenuChoices models={rows} selectedId={choices.runsWith} searchable searchPlaceholder={t("settings.models.searchPlaceholder")}>
						{(matches, searchActiveID, optionID, query) => query ? matches.map((row) => <ReviewerModelItem key={row.id} row={row} choices={choices} optionId={optionID?.(row.id)} searchActive={row.id === searchActiveID} />) : (
							<>
								<OptionMenuSub closeOnSelect>
									<OptionMenuSubTrigger label={t("agentSwitch.agent")} value={agentLabel(value)} />
									<OptionMenuSubContent scrollable className={CHAT_PICKER_SUB_CLASS}>
										{agentItems}
									</OptionMenuSubContent>
								</OptionMenuSub>
								<ReviewerModelSubmenus rows={rows} model={model} mode="" loading={catalogLoading} choices={choices} />
							</>
						)}
					</ModelMenuChoices>
				) : agentItems}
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

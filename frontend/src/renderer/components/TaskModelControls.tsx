import { useCallback, useEffect, useId, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TaskComposerEffortControl, TaskComposerModelControl } from "@aoagents/product-ui";
import { isRefreshingCatalog } from "../hooks/useAgentModelsQuery";
import { acceptsLocalModelID, agentModelDisplayLabel, isConcreteModelID, modelChoiceLabel } from "../lib/agent-model-choices";
import { namesCloudModel } from "../lib/cloud-model-catalog";
import { agentLabel } from "../lib/agent-options";
import { fallbackEffort, PERSISTENT_EFFORT } from "../lib/effort";
import { listsModelVariants } from "../lib/model-variants";
import { AgentModelPicker, type AgentSwitchProps, type PickerSource } from "./chat/AgentSwitchPicker";
import { NativeModePicker } from "./NativeModePicker";
import { AgentModelCombobox } from "./settings/AgentModelCombobox";
import { EffortPicker, formatEffortLabel, type EffortAvailability } from "./settings/EffortPicker";
import { useModelTuning } from "./settings/ModelTuningControls";
import { Button } from "./ui/button";
import { MENU_TRIGGER_CHROME } from "./ui/option-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";
import { TriangleAlert } from "@/components/app-icons";

// The agent, model and effort menus share one compact width.
export const COMPOSER_MENU_WIDTH = "w-[min(14rem,calc(100vw-2rem))]! min-w-0! max-w-[calc(100vw-2rem)]!";

export function TaskEffortPicker({
	disabled,
	label,
	onChange,
	options,
	value,
	defaultEffort,
	availability,
	unverified,
	agentId,
	footer,
	persistentHint,
}: TaskComposerEffortControl & { defaultEffort?: string; availability: EffortAvailability; unverified?: boolean; agentId?: string; footer?: ReactNode; /** What Persistent costs, where it is on a Cloud plan. */ persistentHint?: string }) {
	return (
		<EffortPicker
			label={label}
			disabled={disabled}
			value={value.toLowerCase() === "default" ? "" : value}
			choices={options.map((option) => ({ value: option, hint: option === PERSISTENT_EFFORT ? persistentHint : undefined }))}
			defaultEffort={defaultEffort}
			availability={availability}
			unverified={unverified}
			agentId={agentId}
			onChange={onChange}
			triggerClassName="composer-chip composer-toolbar-option w-fit"
			menuClassName={COMPOSER_MENU_WIDTH}
			footer={footer}
		/>
	);
}

export function TaskModelPicker({
	hostId,
	agentId,
	agentLabel,
	catalog,
	projectId,
	fetching,
	disabled,
	value,
	mode,
	onModelChange,
	onModeChange,
	onRefresh,
	showFollowAgentAction,
	allowNativeSelection = false,
	footer,
	modelHint,
}: TaskComposerModelControl & {
	onRefresh?: () => Promise<void>;
	showFollowAgentAction: boolean;
	hostId?: string;
	/** Offer the native default as a choice and any model ID, as a cloud task can run them. */
	allowNativeSelection?: boolean;
	/** Where the listed models come from. */
	footer?: ReactNode;
	/** A quiet note beside one model's name, such as the one the orchestrator runs. */
	modelHint?: { id: string; label: string };
}) {
	const { t } = useTranslation();

	const namesModel = useCallback((id: string) => allowNativeSelection ? namesCloudModel(agentId, id) : isConcreteModelID(id), [agentId, allowNativeSelection]);
	const pickerKey = JSON.stringify([allowNativeSelection, hostId, projectId, agentId]);
	const models = catalog?.selectionMode === "mode" ? undefined : catalog?.models;
	const displayModels = useMemo(() => (models ?? []).map((item) => ({
		...item,
		label: item.id === "auto" ? t("settings.models.autoRouteLabel") : agentModelDisplayLabel(agentId, item.label),
	})), [agentId, models, t]);

	// Keep the no-agent placeholder until there is an agent to configure.
	if (agentId === "") {
		return (
			<span
				className={`${MENU_TRIGGER_CHROME} composer-chip composer-toolbar-option pointer-events-none w-fit justify-start opacity-50`}
				aria-disabled="true"
				aria-label={t("newTask.model")}
			>
				<span className="truncate text-settings-muted">{t("newTask.selectAgent")}</span>
			</span>
		);
	}

	if (catalog?.selectionMode === "mode") {
		return (
			<NativeModePicker
				key={pickerKey}
				models={catalog.models ?? []}
				mode={mode}
				onModeChange={onModeChange}
				disabled={disabled}
				showFollowAgentAction={showFollowAgentAction}
				triggerClassName="composer-chip composer-toolbar-option w-fit"
				menuClassName={COMPOSER_MENU_WIDTH}
			/>
		);
	}

	// Open Interpreter's native catalog can be empty or partial for a custom
	// provider, so a local task still accepts a model ID it names directly.
	const directEntry = !allowNativeSelection && ((agentId === "open-interpreter" && catalog?.customModelEntry === "direct") || acceptsLocalModelID(agentId, catalog));
	const acceptsCustom = allowNativeSelection || directEntry;
	const refreshing = fetching || isRefreshingCatalog(catalog);
	const loading = refreshing && displayModels.length === 0;
	const failure = catalog?.refreshError || (catalog?.refreshState === "error" ? t("settings.models.refreshFailed") : undefined);
	const notice = loading ? t("settings.models.loading")
		: failure ? t("settings.models.refreshFailed")
		: catalog && !displayModels.length && !acceptsCustom ? t("settings.harness.models.empty")
		: undefined;

	return (
		<AgentModelCombobox
			hostId={hostId}
			key={pickerKey}
			aria-label={t("newTask.model")}
			value={value}
			models={displayModels}
			catalogLoaded={catalog !== undefined}
			catalogSource={catalog?.source}
			catalogCustomEndpoint={catalog?.customEndpoint}
			namesModel={namesModel}
			allowCustom={allowNativeSelection ? catalog?.allowCustom : directEntry}
			customModelEntry={allowNativeSelection ? catalog?.customModelEntry : directEntry ? "direct" : catalog?.customModelEntry === "configured" ? "configured" : "none"}
			onCustom={acceptsCustom ? onModelChange : undefined}
			// Default sends no model, so the project's or the agent's own applies.
			// A local direct-entry task needs it too, to undo a typed model ID.
			onUseDefault={acceptsCustom ? () => onModelChange("") : undefined}
			emptyLabel={allowNativeSelection ? t("newTask.cloudConfiguredDefault") : undefined}
			footer={notice ?? footer}
			modelHint={modelHint}
			agentLabel={agentLabel}
			onRefresh={onRefresh}
			refreshing={refreshing}
			refreshError={onRefresh ? failure : undefined}
			retryAt={catalog?.retryAt}
			disabled={disabled}
			agentId={agentId}
			onChange={onModelChange}
			compact
			recentScope={agentId}
			triggerClassName="composer-chip composer-toolbar-option w-fit"
			menuAlign="start"
			menuClassName={COMPOSER_MENU_WIDTH}
			renderTrigger={(label) => <span className="min-w-0 truncate text-control text-foreground" title={label}>{label}</span>}
		/>
	);
}

export type AgentChoice = { model?: string; mode?: string; effort: string };

/**
 * An agent, model and effort as the chat composer's one picker, for the automation
 * form and the reviewer, with selection state owned by the caller.
 */
export function TaskModelSelection(props: TaskComposerModelControl & {
	effort: string;
	onEffortChange: (value: string) => void;
	/** The picker clearing an effort its model does not offer, apart from a person's pick; defaults to onEffortChange. */
	onEffortReset?: (value: string) => void;
	onValidityChange: (valid: boolean) => void;
	agentSwitch: AgentSwitchProps;
	/** Why the agent's models could not be loaded or checked. */
	warning?: string;
	/** Reads Cloud's model list again, when that can clear the warning. */
	onRetry?: () => Promise<void>;
	/** Takes each pick whole, exactly as made, in place of the change callbacks. */
	onChoice?: (choice: AgentChoice) => void;
	/** Offered while the caller has an effort of its own to clear. */
	onClearEffort?: () => void;
	pickerExtras?: ReactNode;
	onPickerOpenChange?: (open: boolean) => void;
	mark?: ReactNode;
}) {
	const { t } = useTranslation();
	const { agentId, catalog, value, mode, effort, onEffortChange, onValidityChange } = props;
	const models = catalog?.models;
	const selectedModel = value || models?.find((item) => item.isDefault)?.id || "";
	const { selected, invalidEffort, effortChoices, unverifiedEfforts } = useModelTuning({
		models,
		model: selectedModel,
		effort,
		onEffortChange,
		onEffortReset: props.onEffortReset,
		catalogLoaded: catalog !== undefined,
		catalogSource: catalog?.source,
		catalogCustomEndpoint: catalog?.customEndpoint,
		agentId,
	});
	const problemId = useId();
	const problem = props.warning ?? (invalidEffort ? t("settings.models.unsupportedTuning", { role: "" }) : undefined);
	// Only an agent with no models to pick, or a level its model no longer offers, cannot be saved;
	// a warning beside a usable list (cached models, a partial listing) is information.
	const blocking = invalidEffort || (Boolean(props.warning) && !models?.length);
	useEffect(() => onValidityChange(!blocking), [onValidityChange, blocking]);
	const reported = selected?.efforts?.filter((level) => level && level.toLowerCase() !== "default");
	const options = effortChoices.length > 0 ? effortChoices : (reported ?? (effort ? [effort] : []));
	// An agent that picks its own model for each mode lists its modes as the models.
	const modes = catalog?.selectionMode === "mode";
	const defaultMode = modes ? models?.find((item) => item.isDefault && isConcreteModelID(item.id))?.id : undefined;
	// Cursor folds effort and thinking into its model ids; the picker splits them back out.
	const variants = listsModelVariants(agentId);
	const listed = (models ?? []).filter((item) => isConcreteModelID(item.id)).map((item) => ({
		id: item.id,
		label: item.id === "auto" ? t("settings.models.autoRouteLabel") : agentModelDisplayLabel(agentId, modes ? modelChoiceLabel(item) : item.label),
		hint: item.isDefault ? "default" : undefined,
		unavailableReason: item.unavailableReason,
	}));
	const shownId = modes ? mode || defaultMode : selectedModel;
	const unlisted = shownId && isConcreteModelID(shownId) ? shownId : undefined;
	const choose = props.onChoice ?? ((choice: AgentChoice) => {
		if (choice.mode !== undefined && modes) props.onModeChange(choice.mode === defaultMode ? "" : choice.mode);
		if (choice.model !== undefined) props.onModelChange(choice.model);
		if (choice.mode !== undefined && !modes) props.onModeChange(choice.mode);
		onEffortChange(choice.effort);
	});
	const current: PickerSource = {
		models: listed,
		modelId: shownId,
		modelLabel: agentId === "" ? t("newTask.selectAgent") : listed.find((item) => item.id === shownId)?.label ?? unlisted ?? agentLabel(agentId),
		onPickModel: modes
			? (next) => choose({ model: "", mode: next, effort: "" })
			: (next) => {
				const picked = models?.find((item) => next ? item.id === next : item.isDefault);
				const levels = picked?.efforts ?? [];
				choose({
					model: next || picked?.id || "",
					mode: "",
					effort: effort && levels.includes(effort) ? effort : picked?.defaultEffort || fallbackEffort(levels) || "",
				});
			},
		efforts: modes || variants ? [] : options.map((level) => ({ value: level, label: formatEffortLabel(level, t) })),
		// Unset follows the model's own default, which the picker names.
		effort: effort || (unverifiedEfforts ? undefined : fallbackEffort(options, selected?.defaultEffort) || selected?.defaultEffort || undefined),
		unverifiedEfforts: !modes && !variants && unverifiedEfforts,
		onPickEffort: (next) => {
			// An effort edit must stay attached to the model whose levels were offered.
			if (!props.onChoice) {
				props.onModelChange(selectedModel);
				props.onModeChange("");
			}
			choose({ effort: next || selected?.defaultEffort || "" });
		},
		onClearEffort: props.onClearEffort,
	};
	return (
		<div className="flex min-w-0 items-center gap-0.5">
			<AgentModelPicker currentHarness={agentId} current={current} agentSwitch={props.agentSwitch} disabled={props.disabled} loadingModels={props.fetching && !catalog}
				mark={props.mark} extras={props.pickerExtras ? () => props.pickerExtras : undefined} onOpenChange={props.onPickerOpenChange} />
			{/* An icon beside the picker, so a long message never moves it; the whole message opens on hover or focus. */}
			{problem ? (
				<TooltipProvider>
					<Tooltip>
						<TooltipTrigger asChild>
							<Button type="button" variant="quiet" size="icon-xs" aria-label={t("newTask.modelNotice.icon")} aria-describedby={problemId} className={`shrink-0 cursor-default ${blocking ? "text-destructive hover:text-destructive focus-visible:text-destructive" : "text-warning hover:text-warning focus-visible:text-warning"}`}>
								<TriangleAlert aria-hidden="true" className="size-icon-sm" />
							</Button>
						</TooltipTrigger>
						<TooltipContent side="top" className="max-w-80">{problem}</TooltipContent>
					</Tooltip>
				</TooltipProvider>
			) : null}
			{problem ? <span id={problemId} className="sr-only">{problem}</span> : null}
			{problem && props.onRetry ? (
				<Button type="button" size="xs" variant="ghost" className="shrink-0" onClick={() => void props.onRetry?.().catch(() => undefined)}>
					{t("newTask.modelNotice.retry")}
				</Button>
			) : null}
		</div>
	);
}

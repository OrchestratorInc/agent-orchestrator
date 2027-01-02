/**
 * What the next turn will be sent with: model, reasoning effort, approval mode.
 *
 * All three are per-turn on the provider's side, so choosing one changes the next
 * message and never restarts the agent — the running turn keeps what it was
 * dispatched with. That is why this sits in the composer rather than in settings.
 *
 * The catalog comes from the provider, not from a list in AO. Models are added,
 * renamed, hidden per account and gated by entitlement AO cannot see, so a
 * hardcoded list would be wrong within a week. An agent whose provider cannot
 * enumerate models reports none and the model control hides itself.
 *
 * ACP agents advertise those same dimensions as live session options. They share
 * this chrome rather than each growing a row of pickers: model and thought level
 * club into the left-hand control, while a provider-owned mode (such as planning)
 * stays separate from AO's approval policy. The lists inside are still the
 * provider's; only the grouping of the triggers is AO's.
 */

import { uiUsage, useTelemetrySurface } from "../../lib/ui-usage-telemetry";
import { Fragment, useEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode } from "react";
import { Check, ChevronDown, Hand, ListTodo, PencilLine, ShieldAlert, ShieldCheck, ShieldX, SlidersHorizontal, TriangleAlert, type AppIcon } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import {
	OptionMenu,
	OptionMenuContent,
	OptionMenuItem,
	OptionMenuLabel,
	OptionMenuSub,
	OptionMenuSubContent,
	OptionMenuSubTrigger,
	OptionMenuTrigger,
} from "../ui/option-menu";
import { fallbackEffort, useApplyEffortDefault } from "../../lib/effort";
import { cn } from "../../lib/utils";
import { allowsUnverifiedEffortFallback, effortDisplayLabel, EffortMenuItems, EffortPicker, formatEffortLabel, resolveEffortChoices } from "../settings/EffortPicker";
import { agentModelDisplayLabel, isConcreteModelID, splitClaudeModels } from "../../lib/agent-model-choices";
import { Switch } from "../ui/switch";
import { DropdownMenuSegment, DropdownMenuSegmentedRow } from "../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { Button, GHOST_PILL_CLASS } from "../ui/button";
import { agentLabel } from "../../lib/agent-options";
import { AgentModelPicker, autoCompactKind, ToggleRow, type AgentSwitchProps, type PickerSource } from "./AgentSwitchPicker";
import { ModelMenuChoices } from "./ModelMenuChoices";
import { queryShown } from "../../lib/dom-selectors";
import {
	AGY_MODEL_EFFORT,
	choiceIsEnabled,
	displayConfigOptions as sharedDisplayConfigOptions,
	executionModeLabel,
	isFastOption,
	isModelOption,
	isPlanBinary,
	isPlanChoice,
	isPlanMode,
	isThinkingToggle,
	optionCurrentLabel,
	optionIsEnabled,
	partitionConfigOptions,
	toggleValue,
	isDontAskChoice,
} from "../../../../../packages/shared/chat/config-options";
import type {
	ApprovalMode,
	ChatConfigOption,
	ChatConfigOptionValue,
	ChatModel,
	ModelReroute,
	TurnSettings,
} from "../../types/conversation";

/** AO's generic approval modes, used by harnesses without a native vocabulary. */
const APPROVAL_COPY: Record<ApprovalMode, { label: string; description: string }> = {
	default: { label: "Use agent permissions", description: "Follows the agent's own permission settings" },
	"accept-edits": { label: "Accept edits", description: "File edits apply without asking" },
	auto: { label: "Auto-approve", description: "Approves routine actions and asks about risky ones" },
	"bypass-permissions": { label: "Bypass permissions", description: "Never asks before acting" },
};

const APPROVAL_ORDER: ApprovalMode[] = [
	"default",
	"accept-edits",
	"auto",
	"bypass-permissions",
];

const AGY_APPROVAL_COPY: Record<ApprovalMode, { label: string; description?: string }> = {
	...APPROVAL_COPY,
	default: { label: "Ask for approval" },
	auto: { label: "Auto-approve", description: "Edits files and runs commands without asking" },
	"bypass-permissions": { label: "Auto-approve", description: "Edits files and runs commands without asking" },
};

// agy runs AO's bypass exactly as its auto, so its menus list one Auto-approve tier.
const AGY_APPROVAL_ORDER = APPROVAL_ORDER.filter((mode) => mode !== "bypass-permissions");

/** The tier a menu shows as on: agy's bypass is its Auto-approve. */
function shownApprovalMode(harness: string | undefined, mode: ApprovalMode): ApprovalMode {
	return harness === "agy" && mode === "bypass-permissions" ? "auto" : mode;
}

// Hermes' default mode governs only its file-edit tool; ordinary shell commands
// still run without asking, so the copy states what Default actually asks
// about instead of reading stronger than Hermes behaves.
const HERMES_APPROVAL_COPY: Record<ApprovalMode, { label: string; description: string }> = {
	...APPROVAL_COPY,
	default: {
		label: "Use agent permissions",
		description: "Asks before file edits; shell commands run without asking",
	},
};

// Perplexity runs shell commands without asking in every tier.
const PERPLEXITY_APPROVAL_COPY: Record<ApprovalMode, { label: string; description: string }> = {
	...APPROVAL_COPY,
	default: { ...APPROVAL_COPY.default, description: "Edits files and runs commands without asking" },
	"accept-edits": { ...APPROVAL_COPY["accept-edits"], description: "Edits files and runs commands without asking" },
	auto: { ...APPROVAL_COPY.auto, description: "Edits files and runs commands without asking" },
};

// Codex has three distinct permission profiles. Its default is already full
// access in AO's isolated worktree posture, so expose it as that rather than a
// fourth, ambiguous "default" option.
const CODEX_APPROVAL_COPY: Record<ApprovalMode, { label: string; description: string }> = {
	default: { label: "Full access", description: "Edits files and runs commands without asking" },
	"accept-edits": { label: "Ask for approval", description: "Asks before edits and commands that need it" },
	auto: { label: "Approve for me", description: "Only asks about actions detected as potentially unsafe" },
	"bypass-permissions": { label: "Bypass permissions", description: "Never asks before acting" },
};

const CODEX_APPROVAL_ORDER: ApprovalMode[] = [
	"default",
	"accept-edits",
	"auto",
	"bypass-permissions",
];

/** Approval modes the session allows that the selected model cannot run. */
export interface ApprovalModeLimits {
	/** The selected model's name, for the reason each unavailable mode shows. */
	model: string;
	unavailable: ApprovalMode[];
	/** The mode asked for, when `settings.approvalMode` is the one that runs in its place. */
	requested?: ApprovalMode;
}

export { hasProviderPermissionMode, partitionConfigOptions } from "../../../../../packages/shared/chat/config-options";

function setConfigToggle(
	option: ChatConfigOption,
	enabled: boolean,
	apply: (optionId: string, value: ChatConfigOptionValue) => void,
) {
	const value = toggleValue(option, enabled);
	if (value) apply(option.id, value);
}

export const TRIGGER_CLASS = cn(
	"h-7 gap-1 bg-transparent rounded-lg px-3 text-control! leading-4 text-muted-foreground hover:text-foreground data-[state=open]:text-foreground",
	GHOST_PILL_CLASS,
);
export const CHAT_MENU_CLASS = "text-xs!";

export function TurnSettingsBar({
	models,
	settings,
	harness,
	showApprovalMode = true,
	permissionsFixed = false,
	approvalModes,
	approvalModeLimits,
	reroute,
	onChange,
	onClearEffort,
	onRememberPermissions,
	rememberPermissionsPending,
	rememberPermissionsError,
	rememberedPermissionMode,
	appPermissionMode,
	onRememberForAllProjects,
	configOptions,
	onChangeConfigOption,
	configPending,
	error,
	disabled,
	lockedReason,
	autoSelectEffortOnOpen = false,
	catalogSource,
	customEndpointCatalog,
	agentSwitch,
	beforePicker,
	modelsLoading,
	lastModel,
	unsetModelLabel,
	children,
}: {
	models: ChatModel[];
	settings: TurnSettings;
	/** The active provider selects its own supported permission vocabulary. */
	harness?: string;
	/** Cloud permissions are fixed for the session, not a per-turn setting. */
	showApprovalMode?: boolean;
	/** The chat always runs in one permission mode (a V2 orchestrator): no permission control at all. */
	permissionsFixed?: boolean;
	approvalModes?: ApprovalMode[];
	/**
	 * Modes shown disabled, with the reason, because the selected model cannot
	 * run them. When the pick is one of them, settings.approvalMode is the mode
	 * that runs instead and the menu says so.
	 */
	approvalModeLimits?: ApprovalModeLimits;
	/**
	 * The provider answered with a different model than the one chosen. Separate from
	 * `settings` all the way down: settings are what the user asked for, this is what
	 * replied, and folding them together is how the control ends up advertising a
	 * model that is not the one producing the answers.
	 */
	reroute?: ModelReroute;
	/** `picked` is set when the user chose that setting from its own menu. */
	onChange?: (next: TurnSettings, picked?: keyof TurnSettings) => void;
	/** Resets the saved effort to the agent's default. Unset where that is not offered. */
	onClearEffort?: () => void;
	/** `null` forgets the project's remembered mode. */
	onRememberPermissions?: (mode: ApprovalMode | null) => Promise<unknown> | void;
	rememberPermissionsPending?: boolean;
	rememberPermissionsError?: string;
	rememberedPermissionMode?: ApprovalMode;
	/** The mode every project starts in, for an agent that has one. */
	appPermissionMode?: ApprovalMode;
	/** Saves the mode every project starts in; `null` clears it. Replaces the switch with Off, This project and All projects. */
	onRememberForAllProjects?: (mode: ApprovalMode | null) => Promise<unknown> | void;
	/** Controls advertised by an ACP agent for this exact live session. */
	configOptions?: ChatConfigOption[];
	onChangeConfigOption?: (
		optionId: string,
		value: ChatConfigOptionValue,
	) => Promise<unknown> | void;
	/** Prevent overlapping writes because provider responses replace the catalog. */
	configPending?: boolean;
	/**
	 * Pick an effort as soon as this opens when the model reports levels but no
	 * default. Only for a conversation with no turns yet, so reopening an existing
	 * one never changes the effort it was running with. Choosing another model
	 * always selects one regardless.
	 */
	autoSelectEffortOnOpen?: boolean;
	/** Catalog provenance; configured gateways may omit model effort capabilities. */
	catalogSource?: string;
	/** True when the catalog came from a custom endpoint, even when it returned a model list. */
	customEndpointCatalog?: boolean;
	error?: string;
	disabled?: boolean;
	lockedReason?: string;
	/** Turns the model control into one picker for agent, model and effort, laid out before the permissions. */
	agentSwitch?: AgentSwitchProps;
	/** Drawn just before that picker, such as the context meter. */
	beforePicker?: ReactNode;
	/** The agent is starting again; the picker names no model until it reports its own. */
	modelsLoading?: boolean;
	/** The model the chat's agent last reported running, when none is saved. */
	lastModel?: string;
	/** What no chosen model means here, such as a Cloud task's project or agent default, in place of "Choose a model". */
	unsetModelLabel?: string;
	/** Inline controls on the right model row, before the mode/approval picker — queue vs steer. */
	children?: ReactNode;
}) {
	const { t } = useTranslation();
	const displayModels = useMemo(
		() => models.map((model) => ({
			...model,
			displayName: agentModelDisplayLabel(harness, model.displayName),
		})),
		[harness, models],
	);
	const displayConfigOptions = useMemo(
		() => sharedDisplayConfigOptions(configOptions ?? [], harness, displayModels, (mode) => AGY_APPROVAL_COPY[mode as ApprovalMode].label, settings.approvalMode),
		[configOptions, harness, displayModels, settings.approvalMode],
	);
	const selected = displayModels.find((model) => model.id === settings.model);
	const fallback = settings.model ? undefined : displayModels.find((model) => model.default);
	// A catalog miss must not relabel an explicit choice or borrow another model's
	// effort settings. Custom or newly available models may not be listed yet.
	const chosenLabel =
		selected?.displayName ?? settings.model ?? fallback?.displayName ?? unsetModelLabel ?? "Choose a model";
	const rerouted = reroute
		? displayModels.find((model) => model.id === reroute.toModel)?.displayName ?? reroute.toModel
		: undefined;
	const modelLabel = rerouted ?? chosenLabel;
	const settingsOwnerRef = useRef<{ harness: string | undefined; model: string | undefined }>({
		harness,
		model: settings.model,
	});
	const matchedListedModel = Boolean(selected ?? fallback);
	if (
		settingsOwnerRef.current.harness === harness ||
		!settings.model ||
		settings.model !== settingsOwnerRef.current.model ||
		matchedListedModel
	) {
		settingsOwnerRef.current = { harness, model: settings.model };
	}
	const settingsBelongToOtherAgent = Boolean(
		settings.model &&
		settingsOwnerRef.current.harness !== undefined &&
		settingsOwnerRef.current.harness !== harness &&
		!matchedListedModel,
	);
	const switchingAgent = Boolean(agentSwitch?.pending);
	const offerEffortFallback =
		!switchingAgent &&
		!settingsBelongToOtherAgent &&
		allowsUnverifiedEffortFallback(
			harness,
			!modelsLoading,
			Boolean(isConcreteModelID(settings.model ?? "") || matchedListedModel),
			matchedListedModel,
			Boolean(customEndpointCatalog || catalogSource === "configured"),
		);
	const { choices: efforts, unverified: unverifiedEfforts } = resolveEffortChoices(
		(selected ?? fallback)?.efforts,
		offerEffortFallback,
	);
	const selectedEffort =
		settings.reasoningEffort && settings.reasoningEffort !== "default"
			? settings.reasoningEffort
			: (selected ?? fallback)?.defaultEffort;
	const effortLabel = selectedEffort === "default" ? undefined : selectedEffort;
	const approvalCopy =
		harness === "codex" ? CODEX_APPROVAL_COPY
		: harness === "agy" ? AGY_APPROVAL_COPY
		: harness === "hermes" ? HERMES_APPROVAL_COPY
		: harness === "perplexity" ? PERPLEXITY_APPROVAL_COPY
		: APPROVAL_COPY;
	const approvalOrder = harness === "codex" ? CODEX_APPROVAL_ORDER : harness === "agy" ? AGY_APPROVAL_ORDER : APPROVAL_ORDER;
	// Chat pages saved by earlier builds can still hold "ask".
	const readOnly = (settings.approvalMode as string | undefined) === "ask" || Boolean(settings.readOnly && !settings.approvalMode);
	const activeApprovalMode = readOnly ? undefined : shownApprovalMode(harness, settings.approvalMode ?? "default");
	const approvalLabel = activeApprovalMode ? approvalCopy[activeApprovalMode].label : t("chat.permissions.readOnly");
	const approvalUnavailable = (mode: ApprovalMode) =>
		approvalModeLimits?.unavailable.includes(mode) ? `Not available for ${approvalModeLimits.model}` : undefined;
	const approvalNote = approvalModeLimits?.requested
		? `${approvalCopy[approvalModeLimits.requested].label} isn't available for ${approvalModeLimits.model}; using ${approvalLabel}.`
		: undefined;
	// Every row of the approval menu reports its pick as one: a Cloud chat keeps
	// its approval mode unless the change says it came from this menu.
	const pickApprovalMode = (mode: ApprovalMode) => onChange?.({ ...settings, approvalMode: mode }, "approvalMode");
	const modelGroupLabel = effortLabel
		? `${modelLabel} ${formatEffortLabel(effortLabel, t)}`
		: modelLabel;
	const grouped = partitionConfigOptions(displayConfigOptions, harness !== "agy");
	const optionDisabled = Boolean(disabled || configPending || rememberPermissionsPending);
	const settingsProblem = [error, rememberPermissionsError].filter(Boolean).join(" · ") || undefined;
	const applyOption = (optionId: string, value: ChatConfigOptionValue) => {
		if (harness === "agy" && onChange && optionId === "mode" && "value" in value && value.value === AGY_AO_APPROVAL_CHOICE) {
			pickApprovalMode(settings.approvalMode === "bypass-permissions" ? "bypass-permissions" : "auto");
			return;
		}
		if (!onChangeConfigOption) return;
		const providerId = harness === "agy" && optionId === AGY_MODEL_EFFORT
			? configOptions?.find(isModelOption)?.id ?? "model"
			: optionId;
		void Promise.resolve(onChangeConfigOption(providerId, value)).catch(() => {});
	};
	const nativeModelMenu = Boolean(onChange && displayModels.length > 0 && grouped.model.length === 0);
	// A model with effort levels but no provider default would otherwise show no
	// selected effort. AO picks a level and sets it, so what the picker shows is
	// what the next turn uses.
	const acpEffortOption = grouped.effort.at(0);
	// A cleared effort stays cleared until another model is picked.
	const effortModel = `${harness}:${grouped.model[0]?.currentValue ?? settings.model}`;
	const [effortClearedFor, setEffortClearedFor] = useState<string>();
	const effortCleared = effortClearedFor === effortModel;
	useEffect(() => setEffortClearedFor((cleared) => cleared === effortModel ? cleared : undefined), [effortModel]);
	const clearEffort = onClearEffort && (() => {
		setEffortClearedFor(effortModel);
		onClearEffort();
	});
	useApplyEffortDefault(
		`${harness}:${grouped.model.map((option) => option.currentValue).join(":")}`,
		acpEffortOption ? acpFallbackEffort(acpEffortOption) : undefined,
		(value) => {
			if (acpEffortOption) applyOption(acpEffortOption.id, { value });
		},
		{ disabled: optionDisabled || !onChangeConfigOption || effortCleared, applyOnMount: autoSelectEffortOnOpen },
	);
	const nativeEffortUnset = !settings.reasoningEffort || settings.reasoningEffort === "default";
	useApplyEffortDefault(
		`${harness}:${settings.model ?? fallback?.id}`,
		// Only for a model this agent lists: just after a switch the settings can still be
		// the previous agent's, and saving an effort would carry its model onto the new one.
		nativeModelMenu && nativeEffortUnset && !unverifiedEfforts && (selected ?? fallback) ? fallbackEffort(efforts, (selected ?? fallback)?.defaultEffort) : undefined,
		(value) => onChange?.({ ...settings, reasoningEffort: value }),
		{ disabled: optionDisabled || !onChange || effortCleared, applyOnMount: autoSelectEffortOnOpen },
	);
	const modeOption = grouped.mode;
	const inlineExecutionMode =
		grouped.executionMode && isPlanBinary(grouped.executionMode) ? grouped.executionMode : undefined;
	const standaloneExecutionMode =
		grouped.executionMode && !isPlanBinary(grouped.executionMode) ? grouped.executionMode : undefined;
	const planning = isPlanMode(grouped.executionMode);
	// Leaving Plan returns to the approval mode the session was on, not to the
	// provider's bare agent mode, which would silently drop the policy while the
	// picker still displayed it.
	const planReturn = modeOption?.choices.find(
		(choice) => choice.permissionMode === (settings.approvalMode ?? "default"),
	)?.value;
	const clubbedLeft =
		grouped.model.length > 0 ||
		grouped.effort.length > 0 ||
		Boolean(inlineExecutionMode) ||
		grouped.toggles.length > 0 ||
		grouped.extra.length > 0;
	const catalogMode = modeOption
		? modeOption.choices.find((choice) => choice.value === modeOption.currentValue)?.permissionMode
		: readOnly ? undefined : settings.approvalMode ?? "default";
	// When the ACP provider reports accept-edits for a session whose AO tier is auto or
	// bypass-permissions (a many-to-one echo: both map to the same accept-edits choice),
	// remember the effective AO tier rather than the catalog label. An explicit accept-edits
	// selection — where settings.approvalMode is accept-edits — saves accept-edits as before.
	const rememberMode = harness === "agy" && catalogMode === "accept-edits" && modeOption &&
		(settings.approvalMode === "auto" || settings.approvalMode === "bypass-permissions")
		? settings.approvalMode
		: catalogMode;
	// Codex's default is Full access, which the project stores as bypass.
	const remembered = rememberMode !== undefined && rememberedPermissionMode !== undefined && (
		rememberedPermissionMode === rememberMode ||
		(harness === "codex" && rememberMode === "default" && rememberedPermissionMode === "bypass-permissions")
	);
	const projectStored = rememberedPermissionMode !== undefined;
	const rememberScope = remembered ? "project" : !projectStored && appPermissionMode === rememberMode ? "all" : "off";
	const chooseRememberScope = async (scope: string) => {
		if (!onRememberPermissions || !onRememberForAllProjects || !rememberMode || scope === rememberScope) return;
		if (scope === "project") {
			await onRememberPermissions(rememberMode);
			return;
		}
		if (scope === "all") await onRememberForAllProjects(rememberMode);
		if (projectStored) await onRememberPermissions(null);
		if (scope === "off" && appPermissionMode === rememberMode) await onRememberForAllProjects(null);
	};
	const rememberAction = onRememberPermissions && rememberMode && !planning ? onRememberForAllProjects ? (
		<DropdownMenuSegmentedRow
			label="Remember this mode"
			value={rememberScope}
			onValueChange={optionDisabled ? () => {} : (scope) => void chooseRememberScope(scope).catch(() => {})}
			className="mt-1 border-t border-border px-1 pt-2"
		>
			{([["off", "Off"], ["project", "This project"], ["all", "All projects"]] as const).map(([value, label]) => (
				<DropdownMenuSegment key={value} value={value} onSelect={(event) => event.preventDefault()}>{label}</DropdownMenuSegment>
			))}
		</DropdownMenuSegmentedRow>
	) : (
		<ToggleRow
			label="Remember for this project"
			checked={remembered}
			onChange={optionDisabled ? undefined : (on) => {
				void Promise.resolve(onRememberPermissions(on ? rememberMode : null)).catch(() => {});
			}}
			className="mt-1 border-t border-border pt-2"
		/>
	) : null;
	const unified = Boolean(agentSwitch && harness);
	// The unified bar keeps the permission picker beside the Plan chip.
	const showPermissions = !permissionsFixed && (unified || !planning);
	const showRightDropdown = Boolean(children || (showPermissions && ((showApprovalMode && onChange) || modeOption)));
	const showPlanPill = unified && (Boolean(settings.planMode) || (planning && !(standaloneExecutionMode && onChangeConfigOption)));
	const planLeaveValue = planReturn ?? grouped.executionMode?.choices.find((choice) => !isPlanChoice(choice))?.value;
	const leavePlan = () => {
		if (settings.planMode) onChange?.({ ...settings, planMode: undefined });
		else if (grouped.executionMode && planLeaveValue) applyOption(grouped.executionMode.id, { value: planLeaveValue });
	};
	// While planning, a provider whose one mode setting holds plan shows the mode it returns to.
	const shownModeOption = modeOption && planning && planLeaveValue
		? { ...modeOption, currentValue: planLeaveValue }
		: modeOption;
	// With another agent picked, the permission control is the mode it will start in,
	// which it may not share with the chat (Kimi runs only in its default, Pi only bypassed).
	const refusedAuto = settings.approvalMode === "auto" && shownModeOption?.choices.find((choice) => choice.permissionMode === "auto" && choice.unavailableReason);
	const modeNote = refusedAuto && shownModeOption ? `${refusedAuto.name} isn't available; using ${optionCurrentLabel(shownModeOption)}.` : undefined;
	const pending = agentSwitch?.pending;
	const pendingModes = pending ? agentSwitch?.pendingPermissionModes : undefined;
	const showPendingPermissions = Boolean(showPermissions && pending && agentSwitch && pendingModes?.length !== 0);
	const pendingAgent = pending ? agentLabel(pending.harness) : "";
	const pendingRuns = (mode: ApprovalMode) => !pendingModes || pendingModes.includes(mode);
	const chatMode = shownModeOption?.choices.find((choice) => choice.value === shownModeOption.currentValue)?.permissionMode
		?? settings.approvalMode ?? "default";
	const switchBackMode = agentSwitch?.chatPermissionMode ?? (readOnly ? "ask" : chatMode);
	const pendingReadOnly = pending?.harness === "codex" && Boolean(agentSwitch?.codexReadOnly || switchBackMode === "ask");
	const pendingWanted = pending?.approvalMode ?? (switchBackMode === "ask" ? "default" : switchBackMode);
	const pendingMode = pendingRuns(pendingWanted) ? pendingWanted : pendingModes?.[0] ?? pendingWanted;
	const [pendingCopy, pendingOrder] = pending?.harness === "codex" ? [CODEX_APPROVAL_COPY, CODEX_APPROVAL_ORDER] as const
		: pending?.harness === "agy" ? [AGY_APPROVAL_COPY, AGY_APPROVAL_ORDER] as const
		: [pending?.harness === "perplexity" ? PERPLEXITY_APPROVAL_COPY : APPROVAL_COPY, APPROVAL_ORDER] as const;
	const pendingShown = pendingReadOnly ? undefined : shownApprovalMode(pending?.harness, pendingMode);
	const startsInNote = !pendingReadOnly && pendingMode !== pendingWanted
		? t("agentSwitch.startsInMode", { agent: pendingAgent, mode: pendingCopy[pendingWanted].label, target: pendingCopy[pendingMode].label })
		: undefined;
	const readOnlyRow = <PermissionRow title={t("chat.permissions.readOnly")} description={t("chat.permissions.readOnlyNote")} active onSelect={() => undefined} />;
	const primaryModelOption = grouped.model.at(0);
	const fastOption = grouped.toggles.find(isFastOption);
	const thinkingOption = grouped.toggles.find(isThinkingToggle);
	const fastControls = fastOption && onChangeConfigOption
		? { fast: optionIsEnabled(fastOption), onToggleFast: (on: boolean) => setConfigToggle(fastOption, on, applyOption) }
		: {};
	const nativeFastControls = (selected ?? fallback)?.supportsFast && onChange
		? { fast: Boolean(settings.fastMode), onToggleFast: (on: boolean) => onChange({ ...settings, fastMode: on || undefined }) }
		: fastControls;
	const { ultracode, autoCompact } = agentSwitch ?? {};
	// Ultracode works at any effort level, so it is not tied to one.
	const offersUltracode = Boolean(ultracode && harness === "claude-code");
	const compactKind = autoCompact
		? autoCompactKind(harness, nativeModelMenu ? settings.model ?? fallback?.id : primaryModelOption?.currentValue)
		: undefined;
	const ultracodeControls = offersUltracode && ultracode ? { ultracode: ultracode.on, onToggleUltracode: ultracode.onChange } : {};
	// A model the installed CLI is too old for is shown, disabled, but never sent.
	const nativeUnavailable = (id: string) => Boolean(displayModels.find((model) => model.id === id)?.unavailableReason);
	const choiceUnavailable = (id: string) => Boolean(primaryModelOption?.choices.find((choice) => choice.value === id)?.unavailableReason);
	const current: PickerSource = nativeModelMenu && onChange
		? {
			models: (harness === "claude-code" ? displayModels.filter((model) => model.id !== "default") : displayModels)
				.map((model) => ({ id: model.id, label: model.displayName, unavailableReason: model.unavailableReason, hint: model.hint })),
			modelId: settings.model ?? fallback?.id,
			modelLabel,
			// Fast mode is kept only where the newly picked model offers it.
			onPickModel: (id) => {
				if (nativeUnavailable(id)) return;
				onChange({
					...settings,
					model: id,
					reasoningEffort: undefined,
					fastMode: displayModels.find((model) => model.id === id)?.supportsFast ? settings.fastMode : undefined,
				});
			},
			efforts: efforts.map((value) => ({ value, label: formatEffortLabel(value, t) })),
			effort: effortLabel,
			unverifiedEfforts,
			onPickEffort: (value) => onChange({ ...settings, reasoningEffort: value }),
			onClearEffort: clearEffort,
			...ultracodeControls,
			...nativeFastControls,
		}
		: {
			models: (primaryModelOption?.choices ?? [])
				.map((choice) => ({
					id: choice.value, label: choice.name, group: choice.groupName || choice.group,
					aliases: (choice as ChatConfigOption["choices"][number] & { aliases?: string[] }).aliases,
					unavailableReason: choice.unavailableReason,
					hint: choice.hint,
				})),
			modelId: primaryModelOption?.currentValue,
			modelLabel: primaryModelOption ? optionCurrentLabel(primaryModelOption) : agentLabel(harness ?? ""),
			onPickModel: primaryModelOption && onChangeConfigOption
				? (id) => { if (!choiceUnavailable(id)) applyOption(primaryModelOption.id, { value: id }); }
				: undefined,
			efforts: (acpEffortOption?.choices ?? [])
				.filter((choice) => choice.value && choice.value !== "default")
				// A level the provider leaves unnamed is named as AO names it, never left blank.
				.map((choice) => ({ value: choice.value, label: choice.name || formatEffortLabel(choice.value, t) })),
			effort: acpEffortOption?.currentValue && acpEffortOption.currentValue !== "default"
				? acpEffortOption.currentValue
				: undefined,
			onPickEffort: acpEffortOption && onChangeConfigOption
				? (value) => applyOption(acpEffortOption.id, { value })
				: undefined,
			onClearEffort: clearEffort,
			// A mode beside Fast mode, not an effort level.
			...ultracodeControls,
			...fastControls,
			...(thinkingOption && onChangeConfigOption
				? { thinking: optionIsEnabled(thinkingOption), onToggleThinking: (on: boolean) => setConfigToggle(thinkingOption, on, applyOption) }
				: {}),
		};
	const lastLive = useRef<{ key: string; source: PickerSource } | undefined>(undefined);
	const pickerScope = JSON.stringify([agentSwitch?.cloudOrgId, agentSwitch?.hostId, agentSwitch?.projectId]);
	const liveKey = `${pickerScope}:${harness}:${settings.model ?? ""}`;
	if (!modelsLoading && !disabled) lastLive.current = { key: liveKey, source: current };
	// A V2 orchestrator restarts by itself after an app update; its picker must not show that.
	const keptSource = permissionsFixed && modelsLoading && lastLive.current?.key === liveKey ? lastLive.current.source : undefined;
	// Plan and on/off settings live in the add menu; here is anything past the first model and effort.
	const hasPickerExtras = unified && Boolean(onChangeConfigOption) && (grouped.extra.length > 0 ||
		(!nativeModelMenu && (grouped.model.length > 1 || grouped.effort.length > 1)));
	// Handed to the picker on its own, so it can sit beside Fast mode.
	const pickerAutoCompact = unified && (onChangeConfigOption || nativeModelMenu) && compactKind && autoCompact
		? {
			...autoCompact,
			kind: compactKind,
			title: [
				t(compactKind === "toggle" ? "agentSwitch.autoCompactHintToggle" : "agentSwitch.autoCompactHint", { agent: agentLabel(harness ?? "") }),
				...(autoCompact.beforeStart ? [] : [t("agentSwitch.autoCompactRestarts")]),
			].join(" "),
		}
		: undefined;
	// Given the picker's pick, so a setting changed here is a choice, not an abandoned menu.
	const pickerExtras = hasPickerExtras ? (markPick: () => void) => {
		const apply = (optionId: string, value: ChatConfigOptionValue) => {
			markPick();
			applyOption(optionId, value);
		};
		return (
			<>
				{nativeModelMenu ? null : grouped.model.slice(1).map((option) => (
					<OptionSubmenu key={option.id} option={option} onChange={apply} scrollable />
				))}
				{nativeModelMenu ? null : grouped.effort.slice(1).map((option) => (
					<EffortOptionSubmenu key={option.id} option={option} onChange={apply} />
				))}
				{grouped.extra.length > 0 ? <MoreOptionsSubmenu options={grouped.extra} onChange={apply} /> : null}
			</>
		);
	} : undefined;

	const resolvedActiveTurn = useMemo(() => {
		const info = agentSwitch?.activeTurn;
		if (!info) return undefined;
		if (info.modelLabel) return info;
		const fromCatalog = info.modelId
			? displayModels.find((model) => model.id === info.modelId)?.displayName
				?? current.models.find((model) => model.id === info.modelId)?.label
			: undefined;
		return fromCatalog ? { ...info, modelLabel: fromCatalog } : info;
	}, [agentSwitch?.activeTurn, current.models, displayModels]);

	return (
		<div role="group" aria-label="Turn settings" className="flex min-w-0 flex-1 flex-col gap-0.5">
			<div className="flex h-7 min-w-0 flex-1 items-center justify-between gap-2">
				<div className="flex h-7 min-w-0 flex-1 items-center gap-0.5">
					{unified && agentSwitch && harness ? (
						<>
							{beforePicker}
							<AgentModelPicker
								key={pickerScope}
								currentHarness={harness}
								current={keptSource ?? current}
								agentSwitch={agentSwitch}
								activeTurn={resolvedActiveTurn}
								// Stays usable while a pick is saved; overlapping saves are written in order.
								disabled={disabled || rememberPermissionsPending}
								// Only an agent that sends back its own settings has any to load; AO's would just flicker.
								loading={configPending && !nativeModelMenu}
								loadingModels={modelsLoading && !keptSource}
								savedModel={settings.model || lastModel}
								savedEffort={settings.reasoningEffort}
								title={reroute ? `The provider answered with ${rerouted} instead of ${reroute.fromModel ?? chosenLabel}` : undefined}
								lockedReason={lockedReason}
								extras={pickerExtras}
								autoCompact={pickerAutoCompact}
								onCloseAutoFocus={restoreComposerFocus}
							/>
						</>
					) : null}
					{!unified && nativeModelMenu && onChange ? (
						<ModelEffortPicker
							models={harness === "claude-code" ? displayModels.filter((model) => model.id !== "default") : displayModels}
							settings={settings}
							onChange={onChange}
							disabled={optionDisabled}
							modelLabel={modelLabel}
							groupLabel={modelGroupLabel}
							efforts={efforts}
							defaultEffort={(selected ?? fallback)?.defaultEffort}
							availability={efforts.length ? "supported" : (selected ?? fallback)?.efforts !== undefined ? "unsupported" : "unknown"}
							unverified={unverifiedEfforts}
							agentId={harness}
							reroute={reroute}
							rerouted={rerouted}
							chosenLabel={chosenLabel}
							executionMode={inlineExecutionMode}
							planReturn={planReturn}
							toggles={grouped.toggles}
							extraOptions={grouped.extra}
							onChangeConfigOption={onChangeConfigOption ? applyOption : undefined}
						/>
					) : null}

					{!unified && onChangeConfigOption && clubbedLeft && !nativeModelMenu ? (
						<ClubbedConfigPicker
							groupClaude={harness === "claude-code"}
							modelOptions={grouped.model}
							effortOptions={grouped.effort}
							executionMode={inlineExecutionMode}
							planReturn={planReturn}
							toggles={grouped.toggles}
							extraOptions={grouped.extra}
							disabled={optionDisabled}
							onChange={applyOption}
						/>
					) : null}

					{standaloneExecutionMode && onChangeConfigOption ? (
						<ExecutionModePicker
							option={standaloneExecutionMode}
							planReturn={planReturn}
							disabled={optionDisabled}
							lockedReason={lockedReason}
							onChange={applyOption}
						/>
					) : null}

					{/* In the row's free space beside the pickers, so an error never makes the composer taller.
					    The icon always keeps its room, and the whole message opens on hover or keyboard focus. */}
					{settingsProblem ? (
						<TooltipProvider>
							<Tooltip>
								<TooltipTrigger asChild>
									<p role="alert" tabIndex={0} className="ml-1 flex min-w-3.5 flex-1 cursor-default items-center gap-1.5 overflow-hidden text-xs text-destructive">
										<TriangleAlert aria-hidden="true" className="size-icon-sm shrink-0" />
										<span className="min-w-0 truncate">{settingsProblem}</span>
									</p>
								</TooltipTrigger>
								<TooltipContent side="top" className="max-w-80">{settingsProblem}</TooltipContent>
							</Tooltip>
						</TooltipProvider>
					) : null}
				</div>

				{showRightDropdown || children || showPlanPill || showPendingPermissions ? (
					<div className="flex h-7 shrink-0 items-center gap-1">
						{children}
						{showPendingPermissions && pending && agentSwitch ? (
							<Picker
								label={pendingShown ? pendingCopy[pendingShown].label : t("chat.permissions.readOnly")}
								title={startsInNote ?? `Approval policy for ${pendingAgent}`}
								disabled={optionDisabled}
								leadIcon={permissionIcon(pendingShown && permissionLook(pending.harness, pendingShown))}
								showCaret
								alert={Boolean(startsInNote)}
							>
								{startsInNote ? (
									<p role="note" className="flex items-start gap-2 px-3 py-2 text-caption leading-snug text-destructive">
										<TriangleAlert aria-hidden="true" className="mt-[0.8px] size-icon-sm shrink-0" />
										<span>{startsInNote}</span>
									</p>
								) : null}
								{pendingReadOnly ? readOnlyRow : pendingOrder.map((mode) => (
									<PermissionRow
										key={mode}
										mode={permissionLook(pending.harness, mode)}
										title={pendingCopy[mode].label}
										description={pendingRuns(mode) ? pendingCopy[mode].description : t("agentSwitch.modeUnsupported", { agent: pendingAgent })}
										active={mode === pendingShown}
										disabled={!pendingRuns(mode)}
										onSelect={() => agentSwitch.onPendingChange({ ...pending, approvalMode: mode })}
									/>
								))}
							</Picker>
						) : showPermissions && shownModeOption && onChangeConfigOption ? (
							<ConfigOptionPicker
								option={shownModeOption}
								title={harness === "agy" ? "Approval policy for the next turn" : undefined}
								disabled={optionDisabled}
								onChange={(value) => applyOption(shownModeOption.id, value)}
								note={modeNote}
								footer={rememberAction}
								leadIcon={unified ? modeChoiceIcon(shownModeOption.choices.find((choice) => choice.value === shownModeOption.currentValue)) : undefined}
								showCaret
							/>
						) : !permissionsFixed && showApprovalMode && onChange ? (
							<Picker
								label={approvalLabel}
													title="Approval policy for the next turn"
													lockedReason={lockedReason}
													disabled={optionDisabled}
								leadIcon={unified ? permissionIcon(activeApprovalMode && permissionLook(harness, activeApprovalMode)) : undefined}
								showCaret
							>
								{approvalNote ? (
									<p role="note" className="px-3 py-2 text-caption leading-snug text-muted-foreground">{approvalNote}</p>
								) : null}
								{readOnly ? readOnlyRow : approvalOrder.filter((mode) => !approvalModes || approvalModes.includes(mode) || approvalUnavailable(mode)).map((mode) => (
									unified ? (
										<PermissionRow
											key={mode}
											mode={permissionLook(harness, mode)}
											title={approvalCopy[mode].label}
											description={approvalUnavailable(mode) ?? approvalCopy[mode].description}
											active={mode === activeApprovalMode}
											disabled={Boolean(approvalUnavailable(mode))}
											onSelect={() => pickApprovalMode(mode)}
										/>
									) : (
									<OptionMenuItem
										key={mode}
										active={mode === activeApprovalMode}
										radio
										disabled={Boolean(approvalUnavailable(mode))}
										onSelect={() => pickApprovalMode(mode)}
										className={cn("text-xs")}
									>
										<span
											className={cn(
														"text-xs",
												mode === activeApprovalMode
													? "text-foreground"
													: "text-muted-foreground",
											)}
										>
											{approvalCopy[mode].label}
										</span>
										{approvalUnavailable(mode) ? (
											<span className="ml-auto pl-3 text-caption text-muted-foreground">{approvalUnavailable(mode)}</span>
										) : null}
									</OptionMenuItem>
									)
								))}
								{readOnly ? null : rememberAction}
							</Picker>
						) : null}
						{showPlanPill ? (
							<Button
								type="button"
								variant="quiet"
								size="sm"
								aria-pressed
								disabled={optionDisabled}
								onClick={leavePlan}
								aria-label="Plan mode is on. Turn it off"
								title={lockedReason ?? "Plan mode is on. Click to turn it off"}
								className="rounded-lg disabled:pointer-events-auto"
							>
								<ListTodo aria-hidden="true" className="size-icon-sm shrink-0" />
								<span>Plan</span>
							</Button>
						) : null}
					</div>
				) : null}
			</div>
		</div>
	);
}

// The daemon's Auto-approve choice for agy acp, which has no mode that never asks:
// AO runs its auto tiers in accept-edits and approves the rest itself.
const AGY_AO_APPROVAL_CHOICE = "ao-auto-approve";

/** Open state and picks of a model menu, for the model picker's usage counts. */
function useModelPickerTelemetry() {
	const [open, setOpen] = useState(false);
	const markPick = useTelemetrySurface("model_picker", open, { choice: true });
	return { onOpenChange: setOpen, markPick };
}

function ModelEffortPicker({
	models,
	settings,
	onChange,
	disabled,
	modelLabel,
	groupLabel,
	efforts,
	defaultEffort,
	availability,
	unverified = false,
	agentId,
	reroute,
	rerouted,
	chosenLabel,
	executionMode,
	planReturn,
	toggles = [],
	extraOptions = [],
	onChangeConfigOption,
}: {
	models: ChatModel[];
	settings: TurnSettings;
	onChange: (next: TurnSettings) => void;
	disabled?: boolean;
	modelLabel: string;
	groupLabel: string;
	efforts: string[];
	defaultEffort?: string;
	availability: "supported" | "unsupported" | "unknown";
	unverified?: boolean;
	agentId?: string;
	reroute?: ModelReroute;
	rerouted?: string;
	chosenLabel: string;
	executionMode?: ChatConfigOption;
	planReturn?: string;
	toggles?: ChatConfigOption[];
	extraOptions?: ChatConfigOption[];
	onChangeConfigOption?: (optionId: string, value: ChatConfigOptionValue) => void;
}) {
	const { t } = useTranslation();
	const picker = useModelPickerTelemetry();
	// Any applied choice is a pick; a different model is also a model change.
	const change = (next: TurnSettings) => {
		picker.markPick();
		if (next.model !== settings.model) uiUsage.modelChanged();
		onChange(next);
	};
	const catalog = useMemo(() => models.map((model) => ({ ...model, label: model.displayName })), [models]);
	const effortChoices = useMemo(() => efforts.map((value) => ({ value })), [efforts]);
	const savedEffort = settings.reasoningEffort === "default" ? "" : settings.reasoningEffort ?? "";

	return (
		<OptionMenu onOpenChange={picker.onOpenChange}>
				<OptionMenuTrigger variant="ghost"
					showCaret={false}
					disabled={disabled}
					aria-label="Model and reasoning effort for the next turn"
					data-shortcut-target="model-picker"
					data-telemetry-id="composer.model_picker"
					title={
						reroute
							? `The provider answered with ${rerouted} instead of ${reroute.fromModel ?? chosenLabel}${
									reroute.reason ? `: ${reroute.reason}` : ""
								}`
							: "Model and reasoning effort for the next turn"
					}
					className={TRIGGER_CLASS}
				>
					<span className="min-w-0 max-w-[38ch] truncate">{groupLabel}</span>
				</OptionMenuTrigger>
			<OptionMenuContent align="start" className={CHAT_MENU_CLASS} data-telemetry-surface="model_picker" onCloseAutoFocus={restoreComposerFocus}>
				<OptionMenuSub closeOnSelect>
					<OptionMenuSubTrigger label="Model" value={modelLabel} />
					{/* Scroll on an inner strip: the surface utility caps height but wheel
					    events do not reliably reach an outer overflow on nested submenus. */}
					<OptionMenuSubContent data-telemetry-surface="model_picker" scrollable className={CHAT_MENU_CLASS} onFocus={focusModelSearch}>
						<ModelMenuChoices models={catalog} selectedId={settings.model}>
							{(matches, searchActiveID, optionID) => matches.map((model) => (
								<OptionMenuItem
									key={model.id}
									id={optionID?.(model.id)}
									active={model.id === settings.model}
									searchActive={model.id === searchActiveID}
									radio
									disabled={Boolean(model.unavailableReason)}
									onSelect={() => change({ ...settings, model: model.id, reasoningEffort: undefined })}
									className={cn("text-xs", model.id === settings.model ? "text-foreground" : "text-muted-foreground")}
								>
									<UnavailableLabel label={model.displayName} reason={model.unavailableReason} />
								</OptionMenuItem>
							))}
						</ModelMenuChoices>
					</OptionMenuSubContent>
				</OptionMenuSub>

				{efforts.length > 0 || savedEffort ? (
					<OptionMenuSub closeOnSelect>
						<OptionMenuSubTrigger
							label={t("settings.models.effort")}
							value={effortDisplayLabel({ value: savedEffort, choices: effortChoices, followLabel: t("settings.models.effort"), t, defaultEffort })}
						/>
						<OptionMenuSubContent data-telemetry-surface="model_picker" className={CHAT_MENU_CLASS}>
							<EffortMenuItems
								value={savedEffort}
								choices={effortChoices}
								availability={availability}
								unverified={unverified}
								agentId={agentId}
								defaultEffort={defaultEffort}
								compact
								onChange={(value) => change({ ...settings, reasoningEffort: value || undefined })}
							/>
						</OptionMenuSubContent>
					</OptionMenuSub>
				) : null}
				{executionMode && onChangeConfigOption ? (
					<PlanModeToggle option={executionMode} planReturn={planReturn} onChange={onChangeConfigOption} />
				) : null}
				{toggles.map((option) => (
					<ConfigToggle key={option.id} option={option} onChange={onChangeConfigOption!} />
				))}
				{extraOptions.length > 0 && onChangeConfigOption ? (
					<MoreOptionsSubmenu options={extraOptions} onChange={onChangeConfigOption} />
				) : null}
			</OptionMenuContent>
		</OptionMenu>
	);
}

function ClubbedConfigPicker({
	modelOptions,
	effortOptions,
	executionMode,
	planReturn,
	toggles,
	extraOptions,
	disabled,
	onChange,
	groupClaude,
}: {
	groupClaude?: boolean;
	modelOptions: ChatConfigOption[];
	effortOptions: ChatConfigOption[];
	executionMode?: ChatConfigOption;
	planReturn?: string;
	toggles: ChatConfigOption[];
	extraOptions: ChatConfigOption[];
	disabled?: boolean;
	onChange: (optionId: string, value: ChatConfigOptionValue) => void;
}) {
	const { t } = useTranslation();
	const primaryModel = modelOptions.at(0);
	const primaryEffort = effortOptions.at(0);
	const modelLabel = primaryModel ? optionCurrentLabel(primaryModel) : undefined;
	const effortLabel = primaryEffort ? effortDisplayLabel({ ...acpEffortProps(primaryEffort), followLabel: "", t }) : undefined;
	const groupLabel = [modelLabel, effortLabel].filter(Boolean).join(" ") || "More";
	const leftCount =
		modelOptions.length + effortOptions.length + Number(Boolean(executionMode)) + toggles.length + extraOptions.length;
	if (leftCount === 0) return null;
	if (leftCount === 1) {
		if (primaryEffort) {
			return (
				<EffortPicker
					{...acpEffortMenuProps(primaryEffort)}
					disabled={disabled}
					triggerVariant="ghost"
					triggerClassName={TRIGGER_CLASS}
					onChange={(value) => onChange(primaryEffort.id, { value })}
				/>
			);
		}
		if (executionMode)
			return (
				<ExecutionModePicker
					option={executionMode}
					planReturn={planReturn}
					disabled={disabled}
					onChange={onChange}
				/>
			);
		const option = primaryModel ?? toggles[0] ?? extraOptions[0];
		if (!option) return null;
		return (
			<ConfigOptionPicker
				option={option}
				disabled={disabled}
				onChange={(value) => onChange(option.id, value)}
				groupClaude={groupClaude}
				align="start"
			/>
		);
	}

	return (
		<OptionMenu>
				<OptionMenuTrigger variant="ghost"
					showCaret={false}
					disabled={disabled}
					aria-label="Model and reasoning effort for the next turn"
					data-shortcut-target="model-picker"
					title="Model and reasoning effort for the next turn"
					className={TRIGGER_CLASS}
				>
					<span className="min-w-0 max-w-[38ch] truncate">{groupLabel}</span>
				</OptionMenuTrigger>
			<OptionMenuContent align="start" className={CHAT_MENU_CLASS} onCloseAutoFocus={restoreComposerFocus}>
				{modelOptions.map((option) => (
					<OptionSubmenu key={option.id} option={option} onChange={onChange} scrollable groupClaude={groupClaude} />
				))}
				{effortOptions.map((option) => (
					<EffortOptionSubmenu key={option.id} option={option} onChange={onChange} />
				))}
				{executionMode ? <PlanModeToggle option={executionMode} planReturn={planReturn} onChange={onChange} /> : null}
				{toggles.map((option) => (
					<ConfigToggle key={option.id} option={option} onChange={onChange} />
				))}
				{extraOptions.length > 0 ? (
					<MoreOptionsSubmenu options={extraOptions} onChange={onChange} />
				) : null}
			</OptionMenuContent>
		</OptionMenu>
	);
}

// ACP exposes the provider-owned reset as a "default" choice whose description
// names the concrete level it resolves to.
function acpEffortMenuProps(option: ChatConfigOption) {
	const defaultChoice = option.choices.find((choice) => choice.value === "default");
	return {
		value: option.currentValue ?? "",
		choices: option.choices.map((choice) => ({ value: choice.value, label: choice.name })),
		defaultValue: defaultChoice?.value ?? null,
		defaultEffort: defaultChoice?.description,
	};
}

function acpEffortProps(option: ChatConfigOption) {
	const { value, choices, defaultEffort } = acpEffortMenuProps(option);
	return { value: value === "default" ? "" : value, choices, defaultEffort };
}

// ACP exposes the provider-owned reset as a "default" choice. When it names no
// concrete level, nothing is selected, so AO supplies one.
function acpFallbackEffort(option: ChatConfigOption): string | undefined {
	if (option.currentValue && option.currentValue !== "default") return undefined;
	const concrete = option.choices.filter((choice) => choice.value && choice.value !== "default");
	const described = option.choices.find((choice) => choice.value === "default")?.description?.trim().toLowerCase();
	const reported = concrete.find(
		(choice) => described && (choice.value.toLowerCase() === described || choice.name.toLowerCase() === described),
	)?.value;
	return fallbackEffort(
		concrete.map((choice) => choice.value),
		reported,
	);
}

function EffortOptionSubmenu({
	option,
	onChange,
}: {
	option: ChatConfigOption;
	onChange: (id: string, value: ChatConfigOptionValue) => void;
}) {
	const { t } = useTranslation();
	const followLabel = t("settings.models.effort");
	return (
		<OptionMenuSub closeOnSelect>
			<OptionMenuSubTrigger label={followLabel} value={effortDisplayLabel({ ...acpEffortProps(option), followLabel, t })} />
			<OptionMenuSubContent className={CHAT_MENU_CLASS}>
				<EffortMenuItems {...acpEffortMenuProps(option)} compact onChange={(value) => onChange(option.id, { value })} />
			</OptionMenuSubContent>
		</OptionMenuSub>
	);
}

function PlanModeToggle({
	option,
	planReturn,
	onChange,
}: {
	option: ChatConfigOption;
	/** Where turning Plan off goes, when the provider shares one slot for both. */
	planReturn?: string;
	onChange: (optionId: string, value: ChatConfigOptionValue) => void;
}) {
	const planning = isPlanMode(option);
	const next = planning
		? planReturn ?? option.choices.find((choice) => !isPlanChoice(choice))?.value
		: option.choices.find((choice) => isPlanChoice(choice))?.value;
	if (!next) return null;
	return (
		<MenuToggle
			label="Plan Mode"
			checked={planning}
			onCheckedChange={() => onChange(option.id, { value: next })}
		/>
	);
}

// ⌘⇧M opens the model menu from the composer, so closing it (Esc or a choice)
// hands focus back to the composer instead of leaving it on the trigger.
function restoreComposerFocus(event: Event) {
	const trigger = document.querySelector<HTMLElement>("[data-shortcut-target='model-picker'][data-shortcut-opened]");
	if (!trigger) return;
	delete trigger.dataset.shortcutOpened;
	const composer = queryShown<HTMLElement>('[aria-label="Message the agent"]');
	if (!composer || composer.getAttribute("aria-disabled") === "true") return;
	event.preventDefault();
	composer.focus();
}

function ConfigToggle({
	option,
	onChange,
}: {
	option: ChatConfigOption;
	onChange: (optionId: string, value: ChatConfigOptionValue) => void;
}) {
	return (
		<MenuToggle
			label={option.name}
			checked={optionIsEnabled(option)}
			onCheckedChange={(enabled) => {
				if (option.type === "boolean") {
					onChange(option.id, { enabled });
					return;
				}
				const next = option.choices.find((choice) => choiceIsEnabled(choice) === enabled);
				if (next) onChange(option.id, { value: next.value });
			}}
		/>
	);
}

function MenuToggle({
	label,
	checked,
	onCheckedChange,
}: {
	label: string;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
}) {
	return (
		<OptionMenuItem
			// Keep the menu open so several toggles can be flipped, and make Enter on
			// the focused row do what clicking its switch does.
			onSelect={(event) => {
				event.preventDefault();
				onCheckedChange(!checked);
			}}
			className="justify-between gap-4 px-3 py-2 text-xs"
		>
			<span>{label}</span>
			<Switch
				aria-label={label}
				checked={checked}
				// Presentational: the row owns the toggle so a click or Enter fires once.
				tabIndex={-1}
			/>
		</OptionMenuItem>
	);
}

function ExecutionModePicker({
	option,
	planReturn,
	disabled,
	lockedReason,
	onChange,
}: {
	option: ChatConfigOption;
	planReturn?: string;
	disabled?: boolean;
	lockedReason?: string;
	onChange: (optionId: string, value: ChatConfigOptionValue) => void;
}) {
	return (
		<OptionMenu>
			<OptionMenuTrigger variant="ghost"
				showCaret={false}
				disabled={disabled}
				aria-label="Model mode for the next turn"
				aria-description={executionModeLabel(option)}
				title="Model mode for the next turn"
				lockedReason={lockedReason}
				className={TRIGGER_CLASS}
			>
				<span className="min-w-0 max-w-[16ch] truncate">{executionModeLabel(option)}</span>
			</OptionMenuTrigger>
			<OptionMenuContent align="start" className={CHAT_MENU_CLASS}>
				{isPlanBinary(option) ? (
					<PlanModeToggle option={option} planReturn={planReturn} onChange={onChange} />
				) : (
					<ConfigOptionChoices
						option={option}
						onChange={(value) => onChange(option.id, value)}
					/>
				)}
			</OptionMenuContent>
		</OptionMenu>
	);
}

function MoreOptionsSubmenu({
	options,
	onChange,
}: {
	options: ChatConfigOption[];
	onChange: (optionId: string, value: ChatConfigOptionValue) => void;
}) {
	return (
		<OptionMenuSub closeOnSelect>
			<OptionMenuSubTrigger label="More" />
			<OptionMenuSubContent className={CHAT_MENU_CLASS}>
				{options.map((option) => (
					<OptionSubmenu key={option.id} option={option} onChange={onChange} />
				))}
			</OptionMenuSubContent>
		</OptionMenuSub>
	);
}

function OptionSubmenu({
	option,
	label,
	onChange,
	scrollable,
	groupClaude,
}: {
	option: ChatConfigOption;
	/** A semantic label when one provider option is deliberately split in two. */
	label?: string;
	onChange: (optionId: string, value: ChatConfigOptionValue) => void;
	scrollable?: boolean;
	groupClaude?: boolean;
}) {
	const current = optionCurrentLabel(option);
	return (
		<OptionMenuSub closeOnSelect>
			<OptionMenuSubTrigger label={label ?? option.name} value={current} />
			<OptionMenuSubContent
				scrollable={scrollable}
				className={CHAT_MENU_CLASS}
				onFocus={isModelOption(option) ? focusModelSearch : undefined}
			>
				{isModelOption(option) ? (
					<ConfigModelChoices option={option} onChange={(value) => onChange(option.id, value)} groupClaude={groupClaude} />
				) : (
					<ConfigOptionChoices
						option={option}
						onChange={(value) => onChange(option.id, value)}
					/>
				)}
			</OptionMenuSubContent>
		</OptionMenuSub>
	);
}

function ConfigOptionPicker({
	option,
	label,
	title,
	onChange,
	disabled,
	note,
	footer,
	leadIcon,
	showCaret,
	groupClaude,
	align,
}: {
	option: ChatConfigOption;
	label?: string;
	title?: string;
	onChange: (value: ChatConfigOptionValue) => void;
	disabled?: boolean;
	note?: string;
	footer?: ReactNode;
	leadIcon?: AppIcon;
	/** Set on the permission control only. */
	showCaret?: boolean;
	groupClaude?: boolean;
	align?: "start" | "end";
}) {
	return (
		<Picker
			align={align}
			label={label ?? optionCurrentLabel(option)}
			title={title || option.description || option.name}
			disabled={disabled}
			leadIcon={leadIcon}
			showCaret={showCaret}
			onFocus={isModelOption(option) ? focusModelSearch : undefined}
		>
			{note ? <p role="note" className="px-3 py-2 text-caption leading-snug text-muted-foreground">{note}</p> : null}
			{isModelOption(option) ? (
				<ConfigModelChoices option={option} onChange={onChange} groupClaude={groupClaude} />
			) : leadIcon && option.type === "select" ? (
				option.choices.map((choice) => (
					<PermissionRow
						key={choice.value}
						mode={choice.permissionMode}
						refuses={!choice.permissionMode && isDontAskChoice(choice)}
						title={choice.name}
						description={choice.unavailableReason ?? choice.description}
						active={choice.value === option.currentValue}
						disabled={Boolean(choice.unavailableReason)}
						onSelect={() => onChange({ value: choice.value })}
					/>
				))
			) : (
				<ConfigOptionChoices option={option} onChange={onChange} />
			)}
			{footer}
		</Picker>
	);
}

function ConfigModelChoices({
	option,
	onChange,
	groupClaude,
}: {
	option: ChatConfigOption;
	onChange: (value: ChatConfigOptionValue) => void;
	/** Newest model per Claude family first, the rest behind a toggle, as in the new-task picker. */
	groupClaude?: boolean;
}) {
	const { t } = useTranslation();
	const models = useMemo(() => option.choices.map((choice) => ({
		...choice,
		id: choice.value,
		label: choice.name,
	})), [option.choices]);
	const claude = useMemo(() => (groupClaude ? splitClaudeModels(models) : undefined), [groupClaude, models]);
	const [otherOpen, setOtherOpen] = useState(false);
	const selectedIsOther = Boolean(claude?.other.some((model) => model.id === option.currentValue));
	const showOther = otherOpen || selectedIsOther;
	const menuModels = claude ? (showOther ? [...claude.current, ...claude.other] : claude.current) : models;
	return (
		<ModelMenuChoices models={menuModels} selectedId={option.currentValue}>
			{(matches, searchActiveID, optionID) => (
				<>
					<ConfigOptionChoices
						option={{ ...option, choices: matches }}
						onChange={onChange}
						searchActiveID={searchActiveID}
						optionID={optionID}
					/>
					{claude?.other.length && !selectedIsOther ? (
						<OptionMenuItem
							// The composer focuses its editor on any click that bubbles out of the portal,
							// which would pull focus out of the menu and close it.
							onClick={(event) => event.stopPropagation()}
							onSelect={(event) => {
								event.preventDefault();
								setOtherOpen((open) => !open);
							}}
							className="text-xs text-muted-foreground"
							aria-expanded={otherOpen}
						>
							{t("settings.models.otherModels")}
							<ChevronDown className={cn("ml-auto size-icon-xs text-muted-foreground transition-transform", otherOpen && "rotate-180")} aria-hidden="true" />
						</OptionMenuItem>
					) : null}
				</>
			)}
		</ModelMenuChoices>
	);
}

/** A model row's name, with why it cannot be picked beneath it when it cannot. */
function UnavailableLabel({ label, reason }: { label: string; reason?: string }) {
	if (!reason) return <>{label}</>;
	return (
		<span className="block min-w-0">
			<span className="block truncate">{label}</span>
			<span className="block whitespace-normal text-caption text-muted-foreground">{reason}</span>
		</span>
	);
}

function ConfigOptionChoices({
	option,
	onChange,
	searchActiveID,
	optionID,
}: {
	option: ChatConfigOption;
	onChange: (value: ChatConfigOptionValue) => void;
	searchActiveID?: string;
	optionID?: (id: string) => string;
}) {
	if (option.type === "boolean") {
		return (
			<>
				{[true, false].map((enabled) => (
					<OptionMenuItem
							key={String(enabled)}
							active={enabled === option.currentBoolean}
							radio
						onSelect={() => onChange({ enabled })}
						className={cn("text-xs")}
					>
						<span
							className={cn(
								enabled === option.currentBoolean
									? "text-foreground"
									: "text-muted-foreground",
							)}
						>
							{enabled ? "On" : "Off"}
						</span>
					</OptionMenuItem>
				))}
			</>
		);
	}

	return (
		<>
			{option.choices.map((choice, index) => {
				const previousGroup = index > 0 ? option.choices[index - 1]?.group : undefined;
				return (
					<Fragment key={choice.value}>
						{choice.group && choice.group !== previousGroup ? (
							<OptionMenuLabel>
								{choice.groupName || choice.group}
							</OptionMenuLabel>
						) : null}
						<OptionMenuItem
							id={optionID?.(choice.value)}
							active={choice.value === option.currentValue}
							searchActive={choice.value === searchActiveID}
							radio
							disabled={Boolean(choice.unavailableReason)}
							onSelect={() => onChange({ value: choice.value })}
							className={cn("text-xs")}
						>
							<span className="flex w-full items-baseline gap-2">
								<span
									className={cn(
										"text-xs",
										choice.value === option.currentValue
											? "text-foreground"
											: "text-muted-foreground",
									)}
								>
									<UnavailableLabel label={choice.name} reason={choice.unavailableReason} />
								</span>
							</span>
						</OptionMenuItem>
					</Fragment>
				);
			})}
		</>
	);
}

/** setConfigToggle for a write the caller waits on; a toggle already set is not written. */
/** Codex names its modes differently: its default has a free hand and its accept-edits asks first. */
function permissionLook(harness: string | undefined, mode: ApprovalMode): ApprovalMode {
	if (harness !== "codex") return mode;
	return mode === "default" ? "bypass-permissions" : mode === "accept-edits" ? "default" : mode;
}

function permissionIcon(mode: ApprovalMode | undefined, refuses?: boolean): AppIcon {
	if (refuses) return ShieldX;
	if (mode === "bypass-permissions") return ShieldAlert;
	if (mode === "accept-edits") return PencilLine;
	if (mode === "auto") return ShieldCheck;
	return Hand;
}

function modeChoiceIcon(choice: ChatConfigOption["choices"][number] | undefined): AppIcon {
	return permissionIcon(choice?.permissionMode, Boolean(choice && !choice.permissionMode && isDontAskChoice(choice)));
}

/** One permission mode: what it is called, what it lets the agent do, and whether it is on. */
function PermissionRow({
	mode,
	refuses,
	title,
	description,
	active,
	disabled,
	onSelect,
}: {
	mode?: ApprovalMode;
	refuses?: boolean;
	title: string;
	description?: string;
	active: boolean;
	/** The agent cannot run in this mode. */
	disabled?: boolean;
	onSelect: () => void;
}) {
	const Icon = permissionIcon(mode, refuses);
	const unrestricted = mode === "bypass-permissions";
	return (
		<OptionMenuItem active={active} radio disabled={disabled} onSelect={onSelect} className="items-start gap-3 whitespace-normal">
			<Icon aria-hidden="true" className={cn("size-icon-md shrink-0", unrestricted ? "text-warning" : "text-muted-foreground")} />
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className={cn("text-xs", unrestricted ? "text-warning" : "text-foreground")}>{title}</span>
				{description ? (
					<span className={cn("text-caption leading-snug", unrestricted ? "text-warning" : "text-muted-foreground")}>
						{description}
					</span>
				) : null}
			</span>
			{active ? <Check aria-hidden="true" className="mt-0.5 size-icon-sm shrink-0 text-foreground" /> : null}
		</OptionMenuItem>
	);
}

/** A row of the chat box's add menu: an icon, what it is, and what choosing it does. */
export function ComposerMenuRow({
	icon: Icon,
	title,
	description,
	lockedReason,
	checked,
	disabled,
	onSelect,
}: {
	icon: AppIcon;
	title: string;
	description?: string;
	lockedReason?: string;
	checked?: boolean;
	disabled?: boolean;
	onSelect: () => void;
}) {
	return (
		<OptionMenuItem disabled={disabled} onSelect={onSelect} title={lockedReason} className="gap-2">
			<Icon aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
			<span className="shrink-0 text-foreground">{title}</span>
			{description ? <span className="min-w-0 truncate text-muted-foreground">{description}</span> : null}
			{checked ? <Check aria-hidden="true" className="ml-auto size-icon-sm shrink-0 text-foreground" /> : null}
		</OptionMenuItem>
	);
}

/** Claude Code turns Ultracode on for a turn when the user's message names it. */
export function withUltracode(text: string): string {
	return /\bultracode\b/i.test(text) ? text : `Ultracode:\n${text}`;
}

/**
 * The agent's on/off settings as add-menu rows: plan mode and any other switch it advertises.
 * Fast mode is not one of them: it is set in the agent picker, under the effort.
 */
export function ComposerModeItems({
	configOptions,
	settings,
	nativePlan = false,
	onChange,
	onChangeConfigOption,
	disabled,
	lockedReason,
}: {
	configOptions: ChatConfigOption[];
	settings: TurnSettings;
	/** The provider takes plan mode as a per-turn setting from AO. */
	nativePlan?: boolean;
	onChange?: (next: TurnSettings) => void;
	onChangeConfigOption?: (optionId: string, value: ChatConfigOptionValue) => Promise<unknown> | void;
	disabled?: boolean;
	lockedReason?: string;
}) {
	const grouped = partitionConfigOptions(configOptions);
	const apply = (optionId: string, value: ChatConfigOptionValue) => {
		if (onChangeConfigOption) void Promise.resolve(onChangeConfigOption(optionId, value)).catch(() => {});
	};
	const executionMode = onChangeConfigOption && grouped.executionMode && isPlanBinary(grouped.executionMode)
		? grouped.executionMode
		: undefined;
	const planning = isPlanMode(executionMode);
	const planReturn = grouped.mode?.choices.find((choice) => choice.permissionMode === (settings.approvalMode ?? "default"))?.value;
	const planTarget = planning
		? planReturn ?? executionMode?.choices.find((choice) => !isPlanChoice(choice))?.value
		: executionMode?.choices.find(isPlanChoice)?.value;
	const planOn = executionMode ? planning : Boolean(settings.planMode);
	const togglePlan = executionMode
		? planTarget ? () => apply(executionMode.id, { value: planTarget }) : undefined
		: nativePlan && onChange ? () => onChange({ ...settings, planMode: settings.planMode ? undefined : true }) : undefined;
	const rows = [
		...(togglePlan ? [{ icon: ListTodo, title: "Plan mode", on: planOn, toggle: togglePlan }] : []),
		...(onChangeConfigOption ? grouped.toggles.filter((option) => !isFastOption(option)) : []).map((option) => ({
			icon: SlidersHorizontal,
			title: option.name,
			on: optionIsEnabled(option),
			toggle: () => setConfigToggle(option, !optionIsEnabled(option), apply),
		})),
	];
	return rows.map((row, index) => (
		<ComposerMenuRow
			key={index}
			icon={row.icon}
			title={row.title}
			description={lockedReason ?? `Turn ${row.title.toLowerCase()} ${row.on ? "off" : "on"}`}
			lockedReason={lockedReason}
			checked={row.on}
			disabled={disabled}
			onSelect={row.toggle}
		/>
	));
}

/**
 * One dropdown, wearing the chrome Settings uses. These controls are the same
 * kind of thing as a settings row's — pick one of a list — so they are drawn the
 * same way, and the panel sizes itself from the shared surface rather than each
 * picker naming a width of its own.
 */
function Picker({
	label,
	title,
	lockedReason,
	disabled,
	badge,
	children,
	onFocus,
	leadIcon: LeadIcon,
	showCaret = false,
	alert,
	align = "end",
}: {
	label: string;
	title: string;
	lockedReason?: string;
	disabled?: boolean;
	/** The current choice will not hold for the next message: marked red. */
	alert?: boolean;
	/** Set on the permission control: marked with this. */
	leadIcon?: AppIcon;
	/** Show the menu caret. Only the permission control does: it reads as a select. */
	showCaret?: boolean;
	/** A note that belongs on the trigger, e.g. the model that was overridden. */
	badge?: React.ReactNode;
	children: React.ReactNode;
	onFocus?: (event: FocusEvent<HTMLDivElement>) => void;
	/** Which trigger edge the panel pins to: the one that stays put while the label changes width. */
	align?: "start" | "end";
}) {
	// A narrow composer folds an iconed label away; the tooltip and the
	// description still name the current choice.
	const folds = Boolean(alert || LeadIcon);
	return (
		<OptionMenu>
				<OptionMenuTrigger variant="ghost"
					showCaret={showCaret}
					aria-label={title}
					aria-description={folds ? label : undefined}
					title={folds ? `${title}: ${label}` : title}
					lockedReason={lockedReason}
					disabled={disabled}
					className={cn(TRIGGER_CLASS, LeadIcon ? (showCaret ? "pl-2 pr-1" : "px-2") : undefined, alert ? "text-destructive" : undefined)}
				>
					{/* Never-ask mode is a standing risk: its shield keeps a warning tint so it
					    never reads as one more muted label, while the text stays neutral. */}
					{alert ? <TriangleAlert aria-hidden="true" className="size-icon-sm shrink-0 text-destructive" />
						: LeadIcon ? <LeadIcon aria-hidden="true" className={cn("size-icon-sm shrink-0", LeadIcon === ShieldAlert && "text-status-needs-you")} /> : null}
					<span data-composer-label={folds ? "" : undefined} className="min-w-0 max-w-[16ch] truncate">{label}</span>
					{badge}
				</OptionMenuTrigger>
			<OptionMenuContent
				align={align}
				side="top"
				steady
				className={cn(CHAT_MENU_CLASS, LeadIcon ? "w-80 max-h-(--radix-dropdown-menu-content-available-height)!" : undefined)}
				onFocus={onFocus}
			>
				{children}
			</OptionMenuContent>
		</OptionMenu>
	);
}

function focusModelSearch(event: FocusEvent<HTMLDivElement>) {
	if (event.target !== event.currentTarget) return;
	const search = event.currentTarget.querySelector<HTMLInputElement>('input[type="search"]');
	if (search) {
		// Focus search before the menu's roving focus chooses a model.
		event.preventDefault();
		search.focus();
	}
}

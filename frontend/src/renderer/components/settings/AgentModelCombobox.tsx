import { Check, ChevronDown, Loader2, RefreshCw, Search } from "@/components/app-icons";
import { Fragment, type ComponentProps, type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useUiStore } from "../../stores/ui-store";
import { useEdgeFade } from "../../hooks/useEdgeFade";
import { useTranslation } from "react-i18next";
import type { AgentModelCatalog } from "../../hooks/useAgentModelsQuery";
import { useSuppressStrayFocusRing } from "../../hooks/useSuppressStrayFocusRing";
import { isConcreteModelID, isModelSelectable, modelChoiceLabel, splitClaudeModels } from "../../lib/agent-model-choices";
import { fallbackEffort, useApplyEffortDefault } from "../../lib/effort";
import { normalizeModelSearch } from "../../lib/model-search";
import { collapseModelVariants, findModelVariant, listsModelVariants, pickModelVariant, type ModelVariant } from "../../lib/model-variants";
import { cn } from "../../lib/utils";
import { ToggleRow } from "../chat/AgentSwitchPicker";
import { EffortMenuItems, EffortPicker, formatEffortLabel } from "./EffortPicker";
import { useModelTuning, type ModelTuningControlsProps } from "./ModelTuningControls";
import { OptionMenuItem, OptionMenuSub, OptionMenuSubContent, OptionMenuSubTrigger } from "../ui/option-menu";
import { Pressable } from "../ui/pressable";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../ui/dropdown-menu";

const ENABLED_ITEM = '[role="menuitem"]:not([data-disabled]):not([aria-disabled="true"])';
const ENABLED_CHOICE = `${ENABLED_ITEM}[data-model-choice]`;
const MAX_VISIBLE_MODELS = 50;
const MODEL_SEARCH_THRESHOLD = 5;
const MAX_RECENT_MODELS = 3;
const RECENT_MODELS_STORAGE_KEY = "ao.recentModels.v1";
const ignoreEffortChange = () => {};

export type ModelEffortSelection = Pick<ModelTuningControlsProps,
	"effort" | "effortsWithoutModel" | "defaultEffortWithoutModel" | "onEffortChange" | "onEffortReset" | "onValidityChange" | "roleLabel"
>;

// note is a quiet line under the name, such as why a kept model is not listed.
type AgentModel = NonNullable<AgentModelCatalog["models"]>[number] & { note?: string };

type IndexedModel = {
	model: AgentModel;
	id: string;
	label: string;
	provider: string;
	normalizedID: string;
	normalizedLabel: string;
	normalizedProvider: string;
	index: number;
};

type ModelSearchIndex = {
	models: IndexedModel[];
	byID: Map<string, IndexedModel>;
	providerBuckets: Map<string, { models: IndexedModel[]; indexes: Set<number> }>;
	trigramPostings: Map<string, Set<number>>;
};

export type ModelSearchResult = {
	models: IndexedModel[];
	candidateCount: number;
	strategy: "direct" | "provider-index" | "text-index" | "fuzzy-fallback";
};

export function AgentModelCombobox(props: ComponentProps<typeof ScopedModelCombobox>) {
	const scope = JSON.stringify([props.hostId, props.agentId, props.recentScope]);
	return <ScopedModelCombobox key={scope} {...props} />;
}

function ScopedModelCombobox({
	hostId,
	value,
	models,
	effortModels,
	allowCustom,
	customModelEntry,
	agentLabel,
	onRefresh,
	refreshing = false,
	refreshError,
	retryAt,
	onChange,
	onCustom,
	onUseDefault,
	namesModel = isConcreteModelID,
	useDefaultLabel,
	preserveDefaultSelection = false,
	emptyLabel,
	footer,
	modelHint,
	triggerLabel,
	triggerClassName,
	menuAlign = "end",
	menuClassName,
	renderTrigger,
	recentScope,
	compact = false,
	showEffortInTrigger = true,
	effortPlacement = "menu",
	warningClassName,
	agentId,
	tuning,
	disabled = false,
	/** The catalog has answered; an empty list is then a real answer, not a load still in flight. */
	catalogLoaded = true,
	/** A configured gateway catalog may omit efforts for models it can still run. */
	catalogSource,
	/** True when the catalog came from a custom endpoint, even when it returned a model list. */
	catalogCustomEndpoint,
	"aria-label": ariaLabel,
}: {
	hostId?: string;
	value: string;
	models: AgentModel[];
	/** Catalog-backed models for effort capability checks; excludes display-only pins. */
	effortModels?: AgentModel[];
	allowCustom?: boolean;
	customModelEntry?: AgentModelCatalog["customModelEntry"];
	agentLabel?: string;
	onRefresh?: () => void | Promise<void>;
	refreshing?: boolean;
	refreshError?: string;
	retryAt?: string | null;
	onChange: (value: string) => void;
	onCustom?: (value: string) => void;
	/** Offers the agent's native default as a choice, above the listed models. */
	onUseDefault?: () => void;
	/** Which ids name a model rather than the agent's default. Must be stable. */
	namesModel?: (id: string) => boolean;
	/** Names the onUseDefault choice where "project or agent default" does not fit. */
	useDefaultLabel?: string;
	/**
	 * Reports a pick of the catalog's default model or effort as that value
	 * rather than as "" (inherit), so a caller can pin it. Project settings
	 * use this; the composer keeps "default means follow the agent".
	 */
	preserveDefaultSelection?: boolean;
	/** Shown when the agent does not report a concrete model. */
	emptyLabel?: string;
	/** A note under the models, such as where they come from. */
	footer?: ReactNode;
	/** A quiet note beside one model's name, such as the one the orchestrator runs. */
	modelHint?: { id: string; label: string };
	/** Claude Code lists its newest model per family and folds the rest under "Other models". */
	agentId?: string;
	triggerLabel?: string;
	triggerClassName?: string;
	menuAlign?: "start" | "center" | "end";
	menuClassName?: string;
	renderTrigger?: (label: string) => ReactNode;
	/** Persists explicit model choices for this agent and pins them below the current model. */
	recentScope?: string;
	/** Flat model names with no groups or badges.
	 *  Search still shows once the catalog passes MODEL_SEARCH_THRESHOLD,
	 *  same as non-compact mode; only the grouping/decoration is stripped. For
	 *  contexts where the menu should read like a simple choice, not a
	 *  model-management surface. */
	compact?: boolean;
	/** Keep the effort level inside the menu only, off the trigger label. */
	showEffortInTrigger?: boolean;
	/** Callers opt into a combined model and reasoning-effort menu. */
	tuning?: ModelEffortSelection;
	/** "chip" moves reasoning effort out of the model menu into its own picker beside it. */
	effortPlacement?: "menu" | "chip";
	/** Where the unsupported-effort warning sits in the caller's layout. */
	warningClassName?: string;
	disabled?: boolean;
	/** The catalog has answered; an empty list is then a real answer, not a load still in flight. */
	catalogLoaded?: boolean;
	/** A configured gateway catalog may omit efforts for models it can still run. */
	catalogSource?: string;
	/** True when the catalog came from a custom endpoint, even when it returned a model list. */
	catalogCustomEndpoint?: boolean;
	"aria-label": string;
}) {
	const { t } = useTranslation();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const concreteModels = useMemo(
		() => models.filter((model) => namesModel(model.id)),
		[models, namesModel],
	);
	const explicitModel = namesModel(value) ? value : "";
	// Cursor lists one id per model setting: each model shows once, but the variant's id is saved.
	const families = useMemo(
		() => (listsModelVariants(agentId) ? collapseModelVariants(concreteModels) : undefined),
		[agentId, concreteModels],
	);
	const listedModels = useMemo(() => families
		? families.map((family) => ({ ...concreteModels.find((model) => model.id === family.defaultVariant.source)!, id: family.id, label: family.label, provider: family.group }))
		: concreteModels, [concreteModels, families]);
	// A saved variant is checked against the catalog entry it comes from.
	const tunedModel = families ? findModelVariant(families, explicitModel)?.variant.source ?? explicitModel : explicitModel;
	const { selected: effortModel, invalidEffort, effortChoices: effortOptions, unverifiedEfforts } = useModelTuning({
		models: effortModels ?? concreteModels,
		model: tunedModel,
		effort: tuning?.effort ?? "",
		effortsWithoutModel: tuning?.effortsWithoutModel,
		defaultEffortWithoutModel: tuning?.defaultEffortWithoutModel,
		onEffortChange: tuning?.onEffortChange ?? ignoreEffortChange,
		onEffortReset: tuning?.onEffortReset,
		onValidityChange: tuning?.onValidityChange,
		catalogLoaded,
		catalogSource,
		catalogCustomEndpoint,
		agentId,
	});
	const explicitEffort = tuning?.effort?.toLowerCase() === "default" ? "" : tuning?.effort;
	const showEffort = Boolean(tuning && (effortOptions.length || explicitEffort));
	const providerEffort = effortModel?.defaultEffort;
	const defaultEffort = !unverifiedEfforts && providerEffort && effortOptions.includes(providerEffort) ? providerEffort : "";
	// No provider default for these levels: AO picks one and saves it when the
	// model is chosen, so the control never reads as unset.
	const aoDefaultEffort = unverifiedEfforts ? undefined : fallbackEffort(effortOptions, providerEffort);
	const effectiveEffort = explicitEffort || defaultEffort || aoDefaultEffort || "";
	// A caller that pins choices treats an unset model as "follow the agent", so
	// AO's fallback level is not written for it: that would pin an effort right
	// after the choices were cleared.
	useApplyEffortDefault(
		explicitModel,
		tuning && !explicitEffort && !families && !(preserveDefaultSelection && !explicitModel) ? aoDefaultEffort : undefined,
		tuning?.onEffortChange ?? ignoreEffortChange,
		{ disabled: disabled || !tuning },
	);
	const currentEffortLabel = effectiveEffort ? formatEffortLabel(effectiveEffort, t) : t("settings.models.effortNotReported");
	const entryMode = customModelEntry ?? (allowCustom ? "direct" : "none");
	const allowDirectCustom = entryMode === "direct";
	const [search, setSearch] = useState("");
	const [searchFocused, setSearchFocused] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const [effortMenuOpen, setEffortMenuOpen] = useState(false);
	const [awaitingEffort, setAwaitingEffort] = useState(false);
	const [refreshState, setRefreshState] = useState<"idle" | "pending" | "failed">("idle");
	const [recentModelIDs, setRecentModelIDs] = useState(() => readRecentModels(recentScope));
	const normalizedSearch = normalizeModelSearch(search);
	const searchIndex = useMemo(() => buildModelSearchIndex(listedModels), [listedModels]);
	const defaultModel = concreteModels.find((model) => model.isDefault)?.id || "";
	const effectiveModel = explicitModel || defaultModel;
	const found = families ? findModelVariant(families, effectiveModel) : undefined;
	// A folded model saved with its effort apart shows at that effort; a variant id keeps its own.
	const variant = found && explicitEffort && found.variant.source === effectiveModel && found.family.efforts.includes(explicitEffort)
		? { family: found.family, variant: pickModelVariant(found.family, { ...found.variant, effort: explicitEffort }) }
		: found;
	// The row a Cursor variant id shows as is its model's.
	const shownModel = variant?.family.id ?? effectiveModel;
	// Cursor's effort is part of its model variant, so it stays in the model menu.
	const effortChip = effortPlacement === "chip" && !variant;
	// A variant's effort is chosen through the variant, so its levels are not offered twice.
	const effortInMenu = showEffort && !effortChip && !variant;
	const selected = searchIndex.byID.get(modelIDKey(shownModel));
	const hasMultipleProviders = useMemo(
		() =>
			new Set(
				concreteModels
					.map((model) => model.provider?.trim().toLocaleLowerCase())
					.filter((provider): provider is string => Boolean(provider)),
			).size > 1,
		[concreteModels],
	);

	const sharedLabelDetails = useMemo(() => detailsForSharedLabels(searchIndex.models), [searchIndex]);

	const claude = useMemo(
		() => (agentId === "claude-code" ? splitClaudeModels(searchIndex.models) : undefined),
		[agentId, searchIndex],
	);
	const [otherOpen, setOtherOpen] = useState(false);
	const selectedIsOther = Boolean(claude?.other.some((item) => item.id === selected?.id));
	const showOther = otherOpen || selectedIsOther;
	// Count what the menu lists up front: Claude's folded "Other models" don't
	// count until expanded, so four visible models never get a search box.
	const listedModelCount = claude && !showOther ? claude.current.length : concreteModels.length;
	const showSearch = allowDirectCustom || listedModelCount >= MODEL_SEARCH_THRESHOLD || searchFocused || search !== "";

	const rankedModels = useMemo(() => {
		if (!normalizedSearch) {
			const base = claude ? (showOther ? [...claude.current, ...claude.other] : claude.current) : searchIndex.models;
			// Compact mode reads as a plain, stable list — picking a model
			// shouldn't reorder it to the top on the next open.
			return compact ? base : rankInitialModels(base, shownModel, recentModelIDs);
		}
		return searchModelIndex(searchIndex, search).models;
	}, [claude, compact, shownModel, normalizedSearch, recentModelIDs, search, searchIndex, showOther]);

	const visibleModels = useMemo(() => {
		if (rankedModels.length <= MAX_VISIBLE_MODELS) return rankedModels;
		if (!normalizedSearch) return rankedModels.slice(0, MAX_VISIBLE_MODELS);
		const enabled: IndexedModel[] = [];
		const disabled: IndexedModel[] = [];
		for (const item of rankedModels) {
			if (isModelSelectable(item.model)) enabled.push(item);
			else if (disabled.length < MAX_VISIBLE_MODELS) disabled.push(item);
			if (enabled.length === MAX_VISIBLE_MODELS) return enabled;
		}
		return enabled.concat(disabled.slice(0, MAX_VISIBLE_MODELS - enabled.length));
	}, [rankedModels, normalizedSearch]);
	const groups = useMemo(
		() =>
			compact
				? [{ key: "all", label: "", kind: "provider" as const, models: visibleModels }]
				: groupModels(visibleModels, normalizedSearch === "", shownModel, recentModelIDs, {
						pinned: t("settings.models.currentDefaults"),
						recent: t("settings.models.recent"),
					}),
		[compact, shownModel, normalizedSearch, recentModelIDs, t, visibleModels],
	);
	const customSearchValue = search.trim();
	const showCustomSearchAction = allowDirectCustom && customSearchValue !== "" && rankedModels.length === 0;
	// With no identified model, nothing is selected and the menu just lists models.
	// A closed compact picker tells a shared name apart too: by its provider, or by a
	// routed ID. An alias such as "opus" reads worse than the name, so it keeps it.
	const sharedDetail = compact && selected ? sharedLabelDetails.get(selected.id) : undefined;
	let selectedName = selected?.label;
	if (selected && sharedDetail) {
		if (sharedDetail !== selected.id) selectedName = `${selected.label} (${sharedDetail})`;
		else if (selected.id.includes("/")) selectedName = selected.id;
	}
	const currentLabel = (triggerLabel ?? selectedName ?? explicitModel) || emptyLabel || t("settings.models.selectModel");
	const scrollRef = useRef<HTMLDivElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const effortTriggerRef = useRef<HTMLDivElement>(null);
	const focusedItem = useRef<HTMLElement | null>(null);
	useLayoutEffect(() => {
		const item = focusedItem.current;
		if (!menuOpen || !item) return;
		if (item.isConnected && (!item.hasAttribute("data-model-choice") || item.matches(ENABLED_CHOICE))) return;
		if (document.activeElement !== item && document.activeElement !== document.body) return;
		(searchInputRef.current ?? scrollRef.current?.querySelector<HTMLElement>(ENABLED_CHOICE))?.focus();
	});
	useEdgeFade(scrollRef, "y", [menuOpen]);
	const onCloseAutoFocus = useSuppressStrayFocusRing(menuOpen);
	const selectModel = (picked: string, want?: Partial<ModelVariant>) => {
		// A Cursor model keeps the current effort, thinking and speed where it has them.
		const family = families?.find((entry) => entry.id === picked) ?? (want ? variant?.family : undefined);
		const chosen = family ? pickModelVariant(family, { ...(variant?.variant ?? family.defaultVariant), ...want }) : undefined;
		const modelID = chosen?.id ?? picked;
		// A saved effort apart from the model follows the variant, so the two never disagree.
		if (chosen && explicitEffort && chosen.effort !== explicitEffort) tuning?.onEffortChange(chosen.effort ?? "");
		if (recentScope) setRecentModelIDs(rememberRecentModel(recentScope, modelID));
		onChange(!preserveDefaultSelection && modelID === defaultModel ? "" : modelID);
	};
	const selectCatalogModel = (event: Event, item: IndexedModel) => {
		const family = families?.find((entry) => entry.id === item.id);
		const openEffort = family
			? Boolean(tuning) && (family.efforts.length > 1 || family.hasThinkingChoice)
			: Boolean(tuning && !effortChip && item.model.efforts?.some((effort) => effort && effort.toLowerCase() !== "default"));
		if (openEffort) event.preventDefault();
		selectModel(item.id);
		setEffortMenuOpen(openEffort);
		setAwaitingEffort(openEffort);
		if (!openEffort) setMenuOpen(false);
	};
	const catalogItemProps = (item: IndexedModel) => ({
		"data-model-choice": "",
		"aria-current": item.id === shownModel || undefined,
		disabled: !isModelSelectable(item.model),
		onSelect: (event: Event) => selectCatalogModel(event, item),
		onPointerLeave: (event: React.PointerEvent) => {
			if (document.activeElement !== event.currentTarget) event.preventDefault();
		},
	});
	const modelNote = (item: IndexedModel) => {
		const note = item.model.unavailableReason || item.model.note;
		return note && <p className="text-xs text-muted-foreground">{note}</p>;
	};
	const refreshBusy = refreshing || refreshState === "pending";
	const showManualRefresh = Boolean(
		onRefresh && (concreteModels.length === 0 || (normalizedSearch !== "" && rankedModels.length === 0)),
	);
	const runRefresh = async (event: Event) => {
		event.preventDefault();
		if (!onRefresh || refreshBusy) return;
		setRefreshState("pending");
		try {
			await onRefresh();
			setRefreshState("idle");
		} catch (error) {
			const aborted = error !== null && typeof error === "object" && "name" in error && error.name === "AbortError";
			setRefreshState(aborted ? "idle" : "failed");
		}
	};

	const menu = (
		<DropdownMenu
			open={menuOpen}
			onOpenChange={(open) => {
				setMenuOpen(open);
				focusedItem.current = null;
				setSearchFocused(false);
				if (open) {
					setSearch("");
					setOtherOpen(false);
				} else {
					if (refreshState === "failed") setRefreshState("idle");
					setEffortMenuOpen(false);
					setAwaitingEffort(false);
				}
			}}
		>
			<DropdownMenuTrigger asChild disabled={disabled}>
				<Pressable
					className={cn(
						"group/agent-model-trigger settings-option-trigger max-w-full min-w-0 hover:text-settings-label",
						disabled && "opacity-50",
						triggerClassName,
					)}
					aria-label={ariaLabel}
					disabled={disabled}
				>
					{renderTrigger ? (
						renderTrigger(currentLabel)
					) : (
						<span className="min-w-0 truncate">{currentLabel}</span>
					)}
					{effortInMenu && showEffortInTrigger && <span className="shrink-0 text-settings-muted"> · {currentEffortLabel}</span>}
					{variant?.variant.effort && tuning && showEffortInTrigger && <span className="shrink-0 text-settings-muted"> · {formatEffortLabel(variant.variant.effort, t)}</span>}
					<ChevronDown
						className="size-icon-sm shrink-0 text-muted-foreground transition-transform duration-slow ease-out group-data-[state=open]/agent-model-trigger:rotate-180"
						aria-hidden="true"
					/>
				</Pressable>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align={menuAlign}
				onCloseAutoFocus={onCloseAutoFocus}
				onFocusCapture={(event) => {
					focusedItem.current = event.target.matches(ENABLED_ITEM) ? event.target : null;
				}}
				onKeyDownCapture={(event) => {
					if (!showSearch || !menuOpen || event.nativeEvent.isComposing || !event.currentTarget.contains(event.target as Node)) return;
					if (event.target instanceof HTMLElement && (event.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName))) return;

					if ((event.key === "ArrowUp" && event.target === scrollRef.current?.querySelector(ENABLED_CHOICE))
						|| (event.key === "Tab" && event.shiftKey)) {
						event.preventDefault();
						event.stopPropagation();
						searchInputRef.current?.focus();
					} else if (event.key === "Backspace") {
						event.preventDefault();
						event.stopPropagation();
						searchInputRef.current?.focus();
						setSearch((current) => Array.from(current).slice(0, -1).join(""));
					} else if (event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
						event.preventDefault();
						event.stopPropagation();
						searchInputRef.current?.focus();
						setSearch((current) => current + event.key);
					}
				}}
				className={cn("settings-menu-surface max-h-select-menu-max! w-[min(22rem,calc(100vw-2rem))] overflow-hidden! rounded-(--radius-settings-panel) border border-(--color-border-overlay) bg-settings-menu shadow-(--shadow-popover)", menuClassName)}
			>
				{(showSearch || showManualRefresh) && (
					<div className="flex shrink-0 items-center gap-1">
						{showSearch && (
							<div className="relative min-w-0 flex-1">
								<Search
									className="pointer-events-none absolute left-3.5 top-1/2 size-icon-sm -translate-y-1/2 text-settings-muted"
									aria-hidden="true"
								/>
								<input
									ref={searchInputRef}
									type="search"
									aria-label={t("settings.models.searchAria", { label: ariaLabel.toLocaleLowerCase() })}
									value={search}
									onFocus={() => setSearchFocused(true)}
									onBlur={() => setSearchFocused(false)}
									onChange={(event) => setSearch(event.target.value)}
									onKeyDown={(event) => {
										if (event.key === "Escape" && !event.nativeEvent.isComposing) return;
										event.stopPropagation();
										if (event.nativeEvent.isComposing) return;
										if (event.key === "Tab" && !event.shiftKey) {
											event.preventDefault();
											event.currentTarget.closest('[role="menu"]')?.querySelector<HTMLElement>(ENABLED_ITEM)?.focus();
										} else if (event.key === "ArrowUp") {
											event.preventDefault();
											const choices = scrollRef.current?.querySelectorAll<HTMLElement>(ENABLED_CHOICE);
											choices?.[choices.length - 1]?.focus();
										} else if (event.key === "ArrowDown" || event.key === "Enter") {
											event.preventDefault();
											const first = scrollRef.current?.querySelector<HTMLElement>(ENABLED_CHOICE);
											if (event.key === "Enter") first?.click();
											else first?.focus();
										}
									}}
									placeholder={t(
										allowDirectCustom && concreteModels.length === 0
											? "settings.models.custom"
											: hasMultipleProviders
											? "settings.models.searchModelsOrProvidersPlaceholder"
											: "settings.models.searchPlaceholder",
									)}
									className="menu-search-input pl-8!"
								/>
							</div>
						)}
						{showManualRefresh && (
							<DropdownMenuItem
								className="flex size-8 shrink-0 items-center justify-center rounded-md text-settings-muted hover:bg-settings-menu-selected hover:text-settings-label disabled:opacity-50"
								aria-label={refreshBusy ? t("settings.models.refreshing") : t("settings.models.refresh")}
								disabled={refreshBusy}
								onSelect={runRefresh}
							>
								{refreshBusy ? (
									<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
								) : (
									<RefreshCw className="size-icon-sm" aria-hidden="true" />
								)}
							</DropdownMenuItem>
						)}
					</div>
				)}
				{(refreshError || refreshState === "failed") && (
					<div className="flex items-center gap-2 px-2 pb-1 text-xs text-settings-muted" aria-live="polite">
						<DropdownMenuItem
							className="truncate text-warning underline underline-offset-2"
							title={refreshError}
							onSelect={runRefresh}
							disabled={refreshBusy}
						>
							{t("settings.models.retry")}
							{retryAt
								? ` · ${new Date(retryAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
								: ""}
						</DropdownMenuItem>
					</div>
				)}

				<div className="relative grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] overflow-hidden">
					<div
						ref={scrollRef}
						className="model-menu-scroll edge-fade min-h-0 overflow-y-auto overscroll-contain"
					>
						{onUseDefault && normalizedSearch === "" && (
							<>
								<DropdownMenuItem data-model-choice="" onSelect={onUseDefault} className={modelItemClass(explicitModel === "" && !(preserveDefaultSelection && explicitEffort))}>
									<span className="truncate text-settings-label">
										{useDefaultLabel ?? t("settings.models.useConfiguredDefault")}
									</span>
								</DropdownMenuItem>
								{visibleModels.length > 0 && <DropdownMenuSeparator />}
							</>
						)}
						{groups.map((group, groupIndex) => (
							<div key={group.key}>
								{!compact && (groupIndex > 0 || normalizedSearch === "") && <DropdownMenuSeparator />}
								{!compact && <DropdownMenuLabel className="normal-case tracking-normal">{group.label}</DropdownMenuLabel>}
								{group.models.map((item) => (
									<Fragment key={item.id}>
										{compact ? (
											<DropdownMenuItem
												{...catalogItemProps(item)}
												className={modelItemClass(item.id === shownModel)}
											>
												<div className="min-w-0 flex-1">
													<span className="block wrap-anywhere text-foreground" title={item.id}>{item.label}</span>
													{sharedLabelDetails.has(item.id) && (
														<p className="wrap-anywhere text-xs text-muted-foreground">{sharedLabelDetails.get(item.id)}</p>
													)}
													{modelNote(item)}
												</div>
												{modelHint?.id === item.id && (
													<span className="ml-2 shrink-0 text-xs text-muted-foreground">{modelHint.label}</span>
												)}
												{tuning && item.id === shownModel && <Check className="ml-auto size-icon-sm shrink-0" aria-hidden="true" />}
											</DropdownMenuItem>
										) : (
											<DropdownMenuItem
												{...catalogItemProps(item)}
												className={modelItemClass(item.id === shownModel)}
											>
												<div className="flex min-w-0 flex-1 items-center gap-3">
													<div className="min-w-0 flex-1">
														<span className="truncate text-foreground">{item.label}</span>
														{shouldShowModelID(item, visibleModels, normalizedSearch) && (
															<p className="truncate text-xs text-muted-foreground">{item.id}</p>
														)}
														{modelNote(item)}
													</div>
													{modelHint?.id === item.id && (
														<span className="shrink-0 text-xs text-muted-foreground">{modelHint.label}</span>
													)}
													{group.kind !== "provider" && item.provider !== "Other" && (
														<span className="shrink-0 text-xs text-muted-foreground">{item.provider}</span>
													)}
												</div>
											</DropdownMenuItem>
										)}
										{item.model.requiresVersion && agentId === "claude-code" && (
											// The model row is disabled; the way out is the usual update flow.
											<DropdownMenuItem
												onSelect={() => openGlobalSettings("harness", { hostId, focusAgentId: agentId, harnessView: "local", preserveProject: true })}
												className="pl-6 text-xs text-foreground"
											>
												{t("settings.models.updateClaudeCode", { defaultValue: "Update Claude Code" })}
											</DropdownMenuItem>
										)}
									</Fragment>
								))}
							</div>
						))}

						{claude?.other.length && normalizedSearch === "" && !selectedIsOther ? (
							<DropdownMenuItem
								onSelect={(event) => {
									event.preventDefault();
									setOtherOpen((open) => !open);
								}}
								className={cn(modelItemClass(false), "[&_svg]:size-icon-sm")}
								aria-expanded={otherOpen}
							>
								<span className="truncate text-settings-muted">{t("settings.models.otherModels")}</span>
								<ChevronDown className={cn("ml-auto text-muted-foreground transition-transform", otherOpen && "rotate-180")} aria-hidden="true" />
							</DropdownMenuItem>
						) : null}

						{showCustomSearchAction && (
							<DropdownMenuItem data-model-choice="" onSelect={() => onCustom?.(customSearchValue)} className={modelItemClass(false)}>
								{t("settings.models.useCustom", { model: customSearchValue })}
							</DropdownMenuItem>
						)}
						{normalizedSearch !== "" && rankedModels.length === 0 && !allowDirectCustom && (
							<p className="px-2 py-1.5 text-xs text-settings-muted">{t("settings.models.noMatches")}</p>
						)}
						{normalizedSearch === "" && entryMode !== "direct" && !(compact && entryMode === "none") && (
							<>
								<DropdownMenuSeparator />
								<div className="space-y-1 px-2 py-1.5 text-xs text-settings-muted">
									<p className="text-settings-label">{t("settings.models.cantFind")}</p>
									<p>
										{entryMode === "configured"
											? t("settings.models.configureThenRefresh", {
													agent: agentLabel || t("settings.models.selectedAgent"),
												})
											: t("settings.models.unavailable")}
									</p>
									{onRefresh && !refreshError && !showManualRefresh && (
										<DropdownMenuItem
											className="text-settings-label underline underline-offset-2 disabled:opacity-50"
											onSelect={runRefresh}
											disabled={refreshBusy}
										>
											{refreshBusy ? t("settings.models.refreshing") : t("settings.models.refresh")}
										</DropdownMenuItem>
									)}
								</div>
							</>
						)}
						{showSearch && !compact && (
							<p className="px-2 py-1.5 text-xs text-settings-muted" aria-live="polite">
								{t("settings.models.matchingCount", {
									visible: visibleModels.length.toLocaleString(),
									total: rankedModels.length.toLocaleString(),
								})}
								{normalizedSearch === "" && rankedModels.length > MAX_VISIBLE_MODELS
									? t("settings.models.typeToNarrow")
									: ""}
							</p>
						)}
					</div>
				</div>
				{footer && (
					<div className="shrink-0">
						<DropdownMenuSeparator />
						<p className="px-2 py-1.5 text-xs text-settings-muted" aria-live="polite">{footer}</p>
					</div>
				)}
				{/* Cursor's effort and thinking open beside the model like other agents' effort (no fast mode here, as for them). */}
				{variant && tuning && (variant.family.efforts.length > 1 || variant.family.hasThinkingChoice) && (
					<div className="shrink-0">
						<DropdownMenuSeparator />
						<OptionMenuSub open={effortMenuOpen} onOpenChange={(open) => {
							if (open || !awaitingEffort) setEffortMenuOpen(open);
						}}>
							<OptionMenuSubTrigger label={t("settings.models.reasoningEffort", { defaultValue: "Reasoning effort" })} value={variant.variant.effort ? formatEffortLabel(variant.variant.effort, t) : undefined} />
							<OptionMenuSubContent>
								{variant.family.efforts.map((effort) => (
									<OptionMenuItem key={effort} role="menuitemradio" aria-checked={effort === variant.variant.effort} active={effort === variant.variant.effort}
										onSelect={() => { selectModel(variant.variant.id, { effort }); setAwaitingEffort(false); setEffortMenuOpen(false); setMenuOpen(false); }} className="gap-3 text-xs">
										{formatEffortLabel(effort, t)}
										{effort === variant.variant.effort && <Check className="ml-auto size-icon-sm shrink-0" aria-hidden="true" />}
									</OptionMenuItem>
								))}
								{variant.family.hasThinkingChoice && variant.family.efforts.length > 1 && <DropdownMenuSeparator />}
								<ToggleRow label={t("agentSwitch.thinking")} checked={variant.family.hasThinkingChoice ? variant.variant.thinking : undefined} onChange={(thinking) => selectModel(variant.variant.id, { thinking })} />
							</OptionMenuSubContent>
						</OptionMenuSub>
					</div>
				)}
				{effortInMenu && tuning && (
					<div className="shrink-0">
						<DropdownMenuSeparator />
						<OptionMenuSub open={effortMenuOpen} onOpenChange={(open) => {
							if (open || !awaitingEffort) setEffortMenuOpen(open);
						}}>
							<OptionMenuSubTrigger ref={effortTriggerRef} label={t("settings.models.reasoningEffort", { defaultValue: "Reasoning effort" })} value={currentEffortLabel} />
							<OptionMenuSubContent onEscapeKeyDown={(event) => {
								event.preventDefault();
								event.stopPropagation();
								setAwaitingEffort(false);
								setEffortMenuOpen(false);
								effortTriggerRef.current?.focus();
							}}>
								<EffortMenuItems
									value={effectiveEffort}
									choices={effortOptions.map((effort) => ({ value: effort }))}
									defaultValue=""
									defaultEffort={defaultEffort || undefined}
									keepDefaultPick={preserveDefaultSelection}
									availability={effortOptions.length ? "supported" : "unknown"}
									unverified={unverifiedEfforts}
									agentId={agentId}
									compact
									onChange={(effort) => {
										tuning.onEffortChange(!preserveDefaultSelection && effort === defaultEffort ? "" : effort);
										setEffortMenuOpen(false);
										setAwaitingEffort(false);
										setMenuOpen(false);
									}}
								/>
							</OptionMenuSubContent>
						</OptionMenuSub>
					</div>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
	const effortRoleLabel = tuning?.roleLabel ? `${tuning.roleLabel} ` : "";
	// Like useModelTuning: a listed model that reports no efforts hasn't ruled a saved effort out.
	const effortAvailability = effortOptions.length ? "supported" : effortModel && effortModel.efforts === undefined ? "unknown" : "supported";
	return (
		<>
			{/* The wrapper stays put while the catalog loads, so the model trigger is never remounted. */}
			{effortPlacement === "chip" ? (
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					{menu}
					{effortChip && showEffort && tuning && <EffortPicker
						label={`${effortRoleLabel}${t("settings.models.effort")}`}
						value={effectiveEffort}
						choices={effortOptions.map((effort) => ({ value: effort }))}
						defaultEffort={defaultEffort || undefined}
						keepDefaultPick={preserveDefaultSelection || tuning.defaultEffortWithoutModel !== undefined}
						availability={effortAvailability}
						unverified={unverifiedEfforts}
						agentId={agentId}
						disabled={disabled}
						triggerClassName="w-fit"
						onChange={tuning.onEffortChange}
					/>}
				</div>
			) : menu}
			{tuning && invalidEffort && <p role="alert" className={cn("px-1 text-xs leading-row text-warning", warningClassName)}>
				{t("settings.models.unsupportedTuning", { role: effortRoleLabel })}
			</p>}
		</>
	);
}

function modelIDKey(value: string): string {
	return value.trim();
}

function recentModelsStorage(): Storage | undefined {
	if (typeof window === "undefined") return undefined;
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}

function readRecentModelMap(): Record<string, string[]> {
	const storage = recentModelsStorage();
	if (!storage) return {};
	try {
		const parsed: unknown = JSON.parse(storage.getItem(RECENT_MODELS_STORAGE_KEY) ?? "{}");
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const result: Record<string, string[]> = {};
		for (const [scope, values] of Object.entries(parsed)) {
			if (!Array.isArray(values)) continue;
			result[scope] = values
				.filter((value): value is string => typeof value === "string")
				.slice(0, MAX_RECENT_MODELS);
		}
		return result;
	} catch {
		return {};
	}
}

function readRecentModels(scope: string | undefined): string[] {
	return scope ? (readRecentModelMap()[scope] ?? []) : [];
}

function rememberRecentModel(scope: string, modelID: string): string[] {
	const recentModels = readRecentModelMap();
	const next = [modelID, ...(recentModels[scope] ?? []).filter((id) => id !== modelID)].slice(
		0,
		MAX_RECENT_MODELS,
	);
	recentModels[scope] = next;
	try {
		recentModelsStorage()?.setItem(RECENT_MODELS_STORAGE_KEY, JSON.stringify(recentModels));
	} catch {
		// Recents are optional polish; model selection must still work without storage.
	}
	return next;
}

function shouldShowModelID(item: IndexedModel, siblings: IndexedModel[], search: string): boolean {
	if (item.id === item.label) return false;

	const label = item.normalizedLabel;
	const duplicateLabel = siblings.some(
		(candidate) => candidate.id !== item.id && candidate.normalizedLabel === label,
	);
	if (duplicateLabel) return true;

	return search !== "" && item.normalizedID.includes(search) && !label.includes(search);
}

/**
 * What a compact row shows under a name that several models share, keyed by
 * model ID: the provider, or the full ID where the provider repeats too.
 * A name only one model has needs nothing under it.
 */
function detailsForSharedLabels(models: IndexedModel[]): Map<string, string> {
	const byLabel = new Map<string, IndexedModel[]>();
	for (const item of models) byLabel.set(item.normalizedLabel, [...(byLabel.get(item.normalizedLabel) ?? []), item]);
	const details = new Map<string, string>();
	for (const shared of byLabel.values()) {
		if (shared.length < 2) continue;
		const providers = new Map<string, number>();
		for (const item of shared) providers.set(item.normalizedProvider, (providers.get(item.normalizedProvider) ?? 0) + 1);
		for (const item of shared) {
			const providerTellsApart = item.provider !== "Other" && providers.get(item.normalizedProvider) === 1;
			details.set(item.id, providerTellsApart ? item.provider : item.id);
		}
	}
	return details;
}

function providerFromModelID(modelID: string): string {
	const slash = modelID.indexOf("/");
	return slash > 0 ? modelID.slice(0, slash) : "";
}

export function buildModelSearchIndex(models: AgentModel[]): ModelSearchIndex {
	const indexedModels = models.map((model, index) => {
		const label = modelChoiceLabel(model);
		const provider = model.provider?.trim() || providerFromModelID(model.id) || "Other";
		return {
			model,
			id: model.id,
			label,
			provider,
			normalizedID: normalizeModelSearch(model.id),
			normalizedLabel: normalizeModelSearch(label),
			normalizedProvider: normalizeModelSearch(provider),
			index,
		};
	});
	const byID = new Map(indexedModels.map((item) => [modelIDKey(item.id), item]));
	const providerBuckets = new Map<string, { models: IndexedModel[]; indexes: Set<number> }>();
	const trigramPostings = new Map<string, Set<number>>();

	for (const item of indexedModels) {
		const providerKeys = new Set([
			item.normalizedProvider,
			normalizeModelSearch(providerFromModelID(item.id)),
		]);
		for (const providerKey of providerKeys) {
			if (!providerKey) continue;
			const bucket = providerBuckets.get(providerKey) ?? { models: [], indexes: new Set<number>() };
			bucket.models.push(item);
			bucket.indexes.add(item.index);
			providerBuckets.set(providerKey, bucket);
		}

		const itemTrigrams = new Set([
			...trigrams(item.normalizedID),
			...trigrams(item.normalizedLabel),
			...trigrams(item.normalizedProvider),
		]);
		for (const trigram of itemTrigrams) {
			const posting = trigramPostings.get(trigram) ?? new Set<number>();
			posting.add(item.index);
			trigramPostings.set(trigram, posting);
		}
	}

	return { models: indexedModels, byID, providerBuckets, trigramPostings };
}

export function searchModelIndex(index: ModelSearchIndex, query: string): ModelSearchResult {
	const directMatch = index.byID.get(modelIDKey(query));
	if (directMatch && isModelSelectable(directMatch.model)) {
		return { models: [directMatch], candidateCount: 1, strategy: "direct" };
	}

	const normalizedQuery = normalizeModelSearch(query);
	const provider = providerQualifier(normalizedQuery);
	const providerBucket = provider ? index.providerBuckets.get(provider) : undefined;
	const universe = providerBucket?.models ?? index.models;
	const indexedCandidates = trigramCandidates(index, normalizedQuery, providerBucket?.indexes);
	if (indexedCandidates.length > 0) {
		return {
			models: rankMatches(indexedCandidates, normalizedQuery),
			candidateCount: indexedCandidates.length,
			strategy: providerBucket ? "provider-index" : "text-index",
		};
	}

	return {
		models: rankMatches(universe, normalizedQuery),
		candidateCount: universe.length,
		strategy: "fuzzy-fallback",
	};
}

function rankInitialModels(models: IndexedModel[], selectedID: string, recentIDs: string[]): IndexedModel[] {
	const byID = new Map(models.map((item) => [modelIDKey(item.id), item]));
	const result: IndexedModel[] = [];
	const added = new Set<string>();
	const append = (item: IndexedModel | undefined) => {
		if (!item || added.has(item.id)) return;
		added.add(item.id);
		result.push(item);
	};

	append(byID.get(modelIDKey(selectedID)));
	for (const item of models) {
		if (item.model.isDefault) append(item);
	}
	for (const recentID of recentIDs) {
		append(byID.get(modelIDKey(recentID)));
	}
	for (const item of models) append(item);
	return result;
}

function providerQualifier(query: string): string {
	const slash = query.indexOf("/");
	return slash > 0 ? query.slice(0, slash) : "";
}

function trigrams(value: string): string[] {
	if (value.length < 3) return [];
	const result: string[] = [];
	for (let index = 0; index <= value.length - 3; index += 1) {
		result.push(value.slice(index, index + 3));
	}
	return result;
}

function trigramCandidates(
	index: ModelSearchIndex,
	query: string,
	providerIndexes: Set<number> | undefined,
): IndexedModel[] {
	const queryTrigrams = [...new Set(trigrams(query))];
	if (queryTrigrams.length === 0) return [];
	const postings = queryTrigrams.map((trigram) => index.trigramPostings.get(trigram));
	if (postings.some((posting) => !posting)) return [];
	const completePostings = postings as Set<number>[];
	const smallestPosting = completePostings.reduce((smallest, posting) =>
		posting.size < smallest.size ? posting : smallest,
	);
	const matches: IndexedModel[] = [];
	for (const modelIndex of smallestPosting) {
		if (providerIndexes && !providerIndexes.has(modelIndex)) continue;
		if (completePostings.every((posting) => posting.has(modelIndex))) {
			matches.push(index.models[modelIndex]);
		}
	}
	return matches;
}

function rankMatches(models: IndexedModel[], query: string): IndexedModel[] {
	return models
		.map((item) => ({ item, score: modelMatchScore(item, query) }))
		.filter((match): match is { item: IndexedModel; score: number } => match.score !== null)
		.sort((a, b) => a.score - b.score || a.item.index - b.item.index)
		.map((match) => match.item);
}

function modelMatchScore(item: IndexedModel, query: string): number | null {
	const id = item.normalizedID;
	const label = item.normalizedLabel;
	const provider = item.normalizedProvider;
	if (id === query) return 0;
	if (id.startsWith(query)) return 10;
	if (label.startsWith(query)) return 20;
	if (provider.startsWith(query)) return 30;
	if (id.includes(query)) return 40;
	if (label.includes(query)) return 50;
	if (provider.includes(query)) return 60;
	const fuzzyScores = [id, label, provider]
		.map((candidate) => fuzzySubsequenceScore(candidate, query))
		.filter((score): score is number => score !== null);
	return fuzzyScores.length === 0 ? null : 100 + Math.min(...fuzzyScores);
}

function fuzzySubsequenceScore(haystack: string, needle: string): number | null {
	let searchAt = 0;
	let score = 0;
	for (const character of needle) {
		const foundAt = haystack.indexOf(character, searchAt);
		if (foundAt === -1) return null;
		score += foundAt - searchAt;
		searchAt = foundAt + 1;
	}
	return score;
}

type ModelGroup = {
	key: string;
	label: string;
	kind: "pinned" | "recent" | "provider";
	models: IndexedModel[];
};

function groupModels(
	models: IndexedModel[],
	showPinned: boolean,
	selectedID: string,
	recentIDs: string[],
	labels: { pinned: string; recent: string },
) {
	const groups = new Map<string, ModelGroup>();
	const recentSet = new Set(recentIDs);
	for (const item of models) {
		const pinned = showPinned && (item.id === selectedID || item.model.isDefault);
		const recent = showPinned && !pinned && recentSet.has(item.id);
		const kind: ModelGroup["kind"] = pinned ? "pinned" : recent ? "recent" : "provider";
		const key = kind === "provider" ? `provider:${item.provider}` : kind;
		const group = groups.get(key) ?? {
			key,
			label: kind === "pinned" ? labels.pinned : kind === "recent" ? labels.recent : item.provider,
			kind,
			models: [],
		};
		group.models.push(item);
		groups.set(key, group);
	}
	return [...groups.values()];
}

function modelItemClass(selected: boolean): string {
	return cn(
		"settings-menu-item min-w-0 outline-none",
		"focus:bg-interactive-hover focus:text-foreground",
		"data-highlighted:bg-interactive-hover data-highlighted:text-foreground",
		selected && "bg-interactive-active text-foreground",
	);
}

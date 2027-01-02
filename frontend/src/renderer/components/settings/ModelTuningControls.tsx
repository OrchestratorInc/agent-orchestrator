import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import { isConcreteModelID } from "../../lib/agent-model-choices";
import { allowsUnverifiedEffortFallback, EffortPicker, resolveEffortChoices } from "./EffortPicker";
import { SettingsRow } from "./SettingsRow";

type Model = components["schemas"]["AgentModelInfo"];

export type ModelTuningControlsProps = {
	models?: Model[];
	model: string;
	effort: string;
	/** Supported launch efforts when no model override is selected. */
	effortsWithoutModel?: readonly string[];
	/** The effort a session starts at when neither is selected. */
	defaultEffortWithoutModel?: string;
	onEffortChange: (value: string) => void;
	onEffortReset?: (value: string) => void;
	onValidityChange?: (valid: boolean) => void;
	variant: "settings" | "composer";
	roleLabel?: string;
	disabled?: boolean;
	/** The catalog has answered; an empty list is then a real answer, not a load still in flight. */
	catalogLoaded?: boolean;
	/** A configured gateway catalog may omit efforts for models it can still run. */
	catalogSource?: string;
	/** True when the catalog came from a custom endpoint, even when it returned a model list. */
	catalogCustomEndpoint?: boolean;
	/** Excludes variant-based harnesses, whose model id already carries the effort. */
	agentId?: string;
};

export function useModelTuning(props: Omit<ModelTuningControlsProps, "variant" | "disabled">) {
	const {
		models,
		model,
		effort,
		effortsWithoutModel,
		defaultEffortWithoutModel,
		onEffortChange,
		onEffortReset = onEffortChange,
		onValidityChange,
		catalogLoaded = models !== undefined,
		catalogSource,
		catalogCustomEndpoint,
		agentId,
	} = props;
	const previousModel = useRef(model);
	const previousValidity = useRef<boolean | undefined>(undefined);
	const concreteModel = isConcreteModelID(model) ? model : "";
	const selected =
		(concreteModel ? models?.find((item) => item.id === concreteModel) : undefined) ??
		(concreteModel === "" ? models?.find((item) => item.isDefault && isConcreteModelID(item.id)) : undefined) ??
		(concreteModel === "" && effortsWithoutModel ? { id: "", label: "", efforts: [...effortsWithoutModel], defaultEffort: defaultEffortWithoutModel } : undefined);
	// Only a listed model that reports `efforts` has known capabilities. Missing
	// `efforts` (a gateway or off-catalog model) stays lenient, as does a model the
	// loaded catalog does not list.
	const capabilitiesKnown = Boolean(catalogLoaded && selected && selected.efforts !== undefined);
	const invalidEffort = Boolean(effort && capabilitiesKnown && !selected?.efforts?.includes(effort));
	const offerFallback = allowsUnverifiedEffortFallback(
		agentId,
		catalogLoaded,
		Boolean(concreteModel || selected),
		Boolean(selected),
		Boolean(catalogCustomEndpoint || catalogSource === "configured"),
	);
	const { choices: effortChoices, unverified: unverifiedEfforts } = resolveEffortChoices(selected?.efforts, offerFallback);

	useEffect(() => {
		if (previousModel.current === model) return;
		if (!catalogLoaded) return;
		previousModel.current = model;
		// An unlisted model has no capabilities to check, so an effort carried over
		// from the previous one is dropped rather than saved onto it.
		if (!selected) {
			if (effort) onEffortReset("");
			return;
		}
		if (selected.efforts !== undefined && effort && !selected.efforts.includes(effort)) onEffortReset("");
	}, [catalogLoaded, effort, model, onEffortReset, selected]);

	useEffect(() => {
		const valid = !invalidEffort;
		if (previousValidity.current === valid) return;
		previousValidity.current = valid;
		onValidityChange?.(valid);
	}, [invalidEffort, onValidityChange]);
	return { selected, invalidEffort, effortChoices, unverifiedEfforts };
}

export function ModelTuningControls(props: ModelTuningControlsProps) {
	const { t } = useTranslation();
	const { effort, onEffortChange, variant, roleLabel, disabled } = props;
	const { selected, invalidEffort, effortChoices, unverifiedEfforts } = useModelTuning(props);
	const prefix = roleLabel ? `${roleLabel} ` : "";
	const warning = invalidEffort
		? t("settings.models.unsupportedTuning", { role: roleLabel ? `${roleLabel} ` : "" })
		: null;
	const effectiveCatalogLoaded = props.catalogLoaded ?? props.models !== undefined;
	const showControl = effectiveCatalogLoaded || Boolean(selected && selected.efforts !== undefined) || Boolean(effort && effort.toLowerCase() !== "default");
	const effortControl = showControl ? <EffortPicker
		label={`${prefix}${t("settings.models.effort")}`}
		value={effort.toLowerCase() === "default" ? "" : effort}
		choices={effortChoices.map((value) => ({ value }))}
		defaultEffort={selected?.defaultEffort}
		availability={effortChoices.length ? "supported" : selected && selected.efforts !== undefined ? "unsupported" : "unknown"}
		unverified={unverifiedEfforts}
		agentId={props.agentId}
		disabled={disabled}
		onChange={onEffortChange}
		triggerClassName={variant === "composer" ? "composer-chip composer-toolbar-option" : "justify-end"}
	/> : null;
	if (variant === "composer") {
		return effortControl;
	}
	return (
		<>
			{effortControl ? <SettingsRow label={`${prefix}${t("settings.models.effort")}`}>{effortControl}</SettingsRow> : null}
			{warning ? <p role="alert" className="px-1 text-xs leading-row text-warning">{warning}</p> : null}
		</>
	);
}

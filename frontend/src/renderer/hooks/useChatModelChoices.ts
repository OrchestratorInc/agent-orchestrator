import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { claudeChoiceModel } from "../lib/agent-model-choices";
import type { ChatConfigChoice, ChatConfigOption, ChatModel } from "../types/conversation";
import { agentModelsQueryOptions } from "./useAgentModelsQuery";
import { useOfferedModels } from "./useOfferedModels";

export function useChatModelChoices(
	harness: string | undefined,
	controllerModels: ChatModel[],
	options: ChatConfigOption[] | undefined,
	currentModel: string | undefined,
	hostId?: string,
	liveModelsLoaded = true,
	allowDeviceCatalog = true,
) {
	// Claude's live list is family aliases; the new-task picker's catalog carries the versions.
	const isClaude = harness === "claude-code";
	// A provider's own model option (ACP config) replaces the native list below,
	// so the same setting narrows its choices; other options pass through as is.
	const providerModelOption = options?.find(
		(option) => option.type === "select" && (option.category === "model" || option.id === "model"),
	);
	const selectedControllerModel = currentModel
		? controllerModels.find((model) => model.id === currentModel)
		: controllerModels.find((model) => model.default);
	const needCatalogSource = allowDeviceCatalog && !providerModelOption && selectedControllerModel !== undefined && selectedControllerModel.efforts === undefined;
	const showSavedCatalog = allowDeviceCatalog && (isClaude || (!liveModelsLoaded && !providerModelOption));
	const saved = useQuery(agentModelsQueryOptions(showSavedCatalog || needCatalogSource ? harness ?? "" : "", "", hostId));
	const savedCatalog = showSavedCatalog ? saved.data : undefined;
	const sourceCatalog = allowDeviceCatalog ? saved.data : undefined;
	const catalogModels = useMemo(() => {
		// A catalog response may omit models (an older daemon or a mock); treat that
		// like an empty catalog rather than reading through it.
		const savedModels = savedCatalog?.models ?? [];
		if (savedModels.length === 0) return controllerModels;
		return savedModels
			.filter((model) => typeof model?.id === "string" && model.id.toLowerCase() !== "default")
			.map((model) => ({
				id: model.id,
				displayName: model.label || model.id,
				default: Boolean(model.isDefault),
				...(model.unavailableReason ? { unavailableReason: model.unavailableReason } : {}),
			}));
	}, [savedCatalog, controllerModels]);
	// A concrete model id the installed CLI is too old for. Aliases ("opus") are never
	// marked: each CLI resolves them to a model it can run.
	const unavailableReasons = useMemo(() => {
		if (!isClaude) return undefined;
		const reasons = new Map<string, string>();
		for (const model of savedCatalog?.models ?? []) {
			if (model.unavailableReason) reasons.set(model.id, model.unavailableReason);
		}
		return reasons.size > 0 ? reasons : undefined;
	}, [isClaude, savedCatalog]);
	const providerModelChoices = useMemo(
		() => providerModelOption?.choices.map((choice) => ({ id: choice.value, name: choice.name })),
		[providerModelOption],
	);
	// Resolve current Claude aliases before filtering so their labels cannot move
	// to an older enabled model when the current concrete entry is switched off.
	// A cloud chat's choices are filtered by their own ids, as New Task filters its Cloud catalog.
	const resolveClaudeChoice = useMemo(
		() => isClaude && savedCatalog?.models ? claudeChoiceModel(savedCatalog.models) : undefined,
		[isClaude, savedCatalog],
	);
	const currentModels = [currentModel, providerModelOption?.currentValue];
	const { models } = useOfferedModels(harness, catalogModels, {
		hostId,
		keep: [...currentModels, ...currentModels.map((id) => id ? resolveClaudeChoice?.(id)?.id : undefined)],
	});
	// Claude's choices are family aliases ("sonnet"); Settings names catalog ids.
	const claudeChoiceID = useMemo(
		() => resolveClaudeChoice && ((choice: { id: string; name?: string }) => resolveClaudeChoice(choice.id, choice.name)?.id ?? choice.id),
		[resolveClaudeChoice],
	);
	const { models: offeredProviderModels } = useOfferedModels(harness, providerModelChoices, { hostId, keep: [providerModelOption?.currentValue], modelID: claudeChoiceID });
	const configOptions = useMemo(() => {
		if (!providerModelOption) return options;
		const offered = new Set(offeredProviderModels.map((choice) => choice.id));
		const markUnavailable = (choice: ChatConfigChoice): ChatConfigChoice => {
			// A context variant may be gated on its own, or through its base model.
			const reason = unavailableReasons?.get(choice.value) ?? unavailableReasons?.get(choice.value.replace(/\[.*\]$/, ""));
			return reason ? { ...choice, unavailableReason: reason } : choice;
		};
		return options?.map((option) => option === providerModelOption
			? { ...option, choices: option.choices.filter((choice) => offered.has(choice.value)).map(markUnavailable) }
			: option);
	}, [options, offeredProviderModels, providerModelOption, unavailableReasons]);
	return {
		models,
		configOptions,
		catalogSource: sourceCatalog?.source,
		customEndpointCatalog: Boolean(sourceCatalog?.customEndpoint || sourceCatalog?.source === "configured"),
	};
}

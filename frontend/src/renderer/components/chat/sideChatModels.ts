import { displayConfigOptions, partitionConfigOptions } from "../../../../../packages/shared/chat/config-options";
import type { ChatConfigOption, ChatModel } from "../../types/conversation";

/** The main composer's models for a side chat, which stores only a model and an effort, so no Fast mode. */
export function sideChatModels(models: ChatModel[], harness?: string, options: ChatConfigOption[] = []): ChatModel[] {
	const grouped = partitionConfigOptions(displayConfigOptions(options, harness, models, (mode) => mode));
	const model = grouped.model[0];
	if (models.length === 0 || !model) return models.map((entry) => ({ ...entry, supportsFast: undefined }));
	// The agent reports effort levels only for the model it is running.
	const efforts = grouped.effort[0]?.choices.map((choice) => choice.value).filter((value) => value && value !== "default");
	return model.choices.map((choice) => ({
		id: choice.value,
		displayName: choice.name,
		default: choice.value === model.currentValue,
		...(choice.value === model.currentValue ? { efforts } : {}),
		unavailableReason: choice.unavailableReason,
		hint: choice.hint,
	}));
}

/** Keeps a side chat's saved effort listed when its model's levels are unknown or no longer include it. */
export function withSavedEffort(models: ChatModel[], model?: string, effort?: string): ChatModel[] {
	if (!effort || effort === "default") return models;
	return models.map((entry) => (model ? entry.id === model : entry.default) && !entry.efforts?.includes(effort)
		? { ...entry, efforts: [...(entry.efforts ?? []), effort] }
		: entry);
}

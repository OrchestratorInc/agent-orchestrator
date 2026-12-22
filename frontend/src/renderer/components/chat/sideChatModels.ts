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

/** Keeps a side chat's saved model and effort listed when the agent's list lacks them. */
export function withSavedSettings(models: ChatModel[], catalog: ChatModel[] = [], model?: string, effort?: string): { models: ChatModel[]; effortUnlisted: boolean } {
	const listed = models.length === 0 || !model || models.some((entry) => entry.id === model)
		? models
		: [...models, { id: model, displayName: catalog.find((entry) => entry.id === model)?.displayName ?? model, default: false }];
	const selected = listed.find((entry) => model ? entry.id === model : entry.default);
	if (!selected || !effort || effort === "default" || selected.efforts?.includes(effort)) return { models: listed, effortUnlisted: false };
	return {
		models: listed.map((entry) => entry === selected ? { ...entry, efforts: [...(entry.efforts ?? []), effort] } : entry),
		effortUnlisted: true,
	};
}

import { isEffortOption, isModelOption } from "../../../../../packages/shared/chat/config-options";
import type { ChatConfigChoice, ChatConfigOption, ChatModel } from "../../types/conversation";

/**
 * What a side chat's picker offers: the main composer's choices with the side
 * chat's own model and effort selected. Claude's are its provider options, as in
 * the main composer; other agents list plain models.
 */
export function sideChatChoices(
	models: ChatModel[],
	harness: string | undefined,
	options: ChatConfigOption[] | undefined,
	side: { model?: string; effort?: string },
): { models: ChatModel[]; configOptions?: ChatConfigOption[] } {
	const effort = side.effort && side.effort !== "default" ? side.effort : undefined;
	const modelOption = harness === "claude-code" ? options?.find(isModelOption) : undefined;
	if (modelOption?.choices.length) {
		// With no model saved, the side chat runs the agent's default, whatever the main chat runs.
		const currentValue = side.model || (modelOption.choices.find((choice) => choice.value === "default")?.value ?? models.find((model) => model.default)?.id);
		const choices = !currentValue || modelOption.choices.some((choice) => choice.value === currentValue)
			? modelOption.choices
			: [...modelOption.choices, { value: currentValue, name: models.find((model) => model.id === currentValue)?.displayName ?? currentValue }];
		// "default" and the model its description names are the same model.
		const concrete = (value?: string) => {
			const followed = value === "default" ? choices.find((choice) => choice.value === value)?.description?.trim().toLowerCase() : undefined;
			return (followed && choices.find((choice) => choice.name.toLowerCase() === followed)?.value) || value;
		};
		const listed = models.find((model) => model.id === currentValue);
		// A local agent reports effort levels only for the model the main chat runs.
		const running = concrete(currentValue) === concrete(modelOption.currentValue) ? options?.find(isEffortOption)?.choices : undefined;
		const levels: ChatConfigChoice[] = (running ?? listed?.efforts?.map((value) => ({ value, name: "" })) ?? [])
			.filter((choice) => choice.value && choice.value !== "default");
		if (effort && !levels.some((choice) => choice.value === effort)) levels.push({ value: effort, name: "" });
		return {
			models,
			configOptions: [
				{ ...modelOption, choices, currentValue },
				...(levels.length > 0
					? [{ id: "effort", name: "Effort", category: "thought_level", type: "select" as const, currentValue: effort ?? listed?.defaultEffort, choices: levels }]
					: []),
			],
		};
	}
	// A side chat stores no Fast mode, so none is offered.
	const offered: ChatModel[] = models.map((model) => ({ ...model, supportsFast: undefined }));
	const saved = offered.length === 0 || !side.model || offered.some((model) => model.id === side.model)
		? offered
		: [...offered, { id: side.model, displayName: side.model, default: false }];
	return {
		models: effort
			? saved.map((model) => (side.model ? model.id === side.model : model.default) && !model.efforts?.includes(effort)
				? { ...model, efforts: [...(model.efforts ?? []), effort] }
				: model)
			: saved,
	};
}

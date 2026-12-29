import { claudeChoiceModel, newestClaudeFamilyModel } from "../../shared/models/agent-model-choices";
import { listsModelVariants } from "../../shared/models/model-variants";
import { modelFamilies } from "./modelAvailability";

type Row = {
	id: string;
	label?: string;
	displayName?: string;
	efforts?: string[];
	unavailableReason?: string;
	default?: boolean;
	isDefault?: boolean;
};

// Resolve capabilities only. The ID in the draft or session stays byte-for-byte intact.
export function modelRow<T extends Row>(harness: string | undefined, models: readonly T[], id?: string): T | undefined {
	if (!id) return models.find((item) => item.default || item.isDefault);
	const exact = models.find((item) => item.id === id);
	if (harness !== "claude-code" || exact?.unavailableReason || exact?.efforts?.length) return exact;
	const base = id.replace(/\[1m\]$/i, "");
	const direct = exact ?? models.find((item) => item.id === base);
	if (direct?.unavailableReason || direct?.efforts?.length || !/^(fable|opus|sonnet|haiku)$/i.test(base)) return direct;
	const rows = models.map((item) => ({ ...item, label: item.label ?? item.displayName ?? item.id }));
	const match = newestClaudeFamilyModel(rows, base) ?? claudeChoiceModel(rows)?.(base);
	return models.find((item) => item.id === match?.id) ?? direct;
}

export function rejectsEffort(levels: readonly string[] | undefined, effort?: string): boolean {
	return Boolean(effort && effort !== "default" && levels?.some((level) => level !== "default") && !levels.includes(effort));
}

export class ModelSelectionError extends Error {}

export function checkModelSelection(harness: string | undefined, models: readonly Row[], model?: string, effort?: string, allowCustom = false) {
	const row = modelRow(harness, models, model);
	if (model && !row && models.length && !allowCustom) {
		// Some agents persist a family ID and encode its effort in the variant.
		if (listsModelVariants(harness)) {
			const family = modelFamilies(models.map((item) => ({ ...item, label: item.label ?? item.displayName ?? item.id }))).find((item) => item.id === model);
			if (family && !family.unavailableReason && !rejectsEffort(family.efforts, effort)) return;
		}
		throw new ModelSelectionError("The model is no longer listed. Choose another model and try again.");
	}
	if (row?.unavailableReason) throw new ModelSelectionError("The model is unavailable. Choose another model and try again.");
	if (rejectsEffort(row?.efforts, effort)) throw new ModelSelectionError("This model no longer offers the selected effort. Choose another effort and try again.");
}

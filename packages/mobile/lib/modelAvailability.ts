import { collapseModelVariants, groupModelsByVendor, type ModelFamily } from "../../shared/models/model-variants";

type ListedModel = { id: string; label: string; unavailableReason?: string; efforts?: string[]; defaultEffort?: string };

export function modelFamilies(models: readonly ListedModel[]): (ModelFamily & { unavailableReason?: string })[] {
	const byId = new Map(models.map((model) => [model.id, model]));
	return groupModelsByVendor(collapseModelVariants([...models])).map((family): ModelFamily & { unavailableReason?: string } => {
		const available = family.variants.filter((variant) => !byId.get(variant.source)?.unavailableReason);
		if (!available.length) return { ...family, unavailableReason: byId.get(family.defaultVariant.source)?.unavailableReason };
		return {
			...family,
			variants: available,
			defaultVariant: available.find((variant) => variant.id === family.defaultVariant.id) ?? available[0],
			efforts: family.efforts.filter((effort) => available.some((variant) => variant.effort === effort)),
		};
	}).sort((a, b) => Number(Boolean(a.unavailableReason)) - Number(Boolean(b.unavailableReason)));
}

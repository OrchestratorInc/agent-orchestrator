import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { agentModelDisplayLabel, mergeSameNamedModels, splitClaudeModels } from "./agent-model-choices";
import { readableModelLabel } from "./model-variants";

// Claude Code reaches one model by several ids: its concrete id ("claude-opus-5-5"), a family
// alias ("opus", which the daemon labels with the family's newest version) and a context alias
// ("opus[1m]"). The agent picker names a catalog model by its display label, then lists
// claudeOrder(mergeSameNamedModels(models, chosen)) (AgentSwitchPicker). Each model must show
// once, and every id must still reach it (#7370 listed "Opus 5.5" twice).

type CatalogModel = { id: string; label: string; unavailableReason?: string };
type Row = { id: string; label: string; aliases?: string[]; unavailableReason?: string };

const FAMILIES = ["fable", "opus", "sonnet", "haiku"] as const;
const VERSIONS = [[5, 5], [5, 1], [4, 7]] as const;
const title = (family: string) => family[0].toUpperCase() + family.slice(1);

const familyArb = fc.record({
	family: fc.constantFrom(...FAMILIES),
	versions: fc.subarray([...VERSIONS], { minLength: 1 }),
	dated: fc.boolean(),
	alias: fc.boolean(),
	contextAlias: fc.boolean(),
	unavailable: fc.array(fc.nat(4), { maxLength: 2 }),
});

// The catalog as the daemon sends it: the provider's concrete models, plus family aliases
// labeled by LabelClaudeAliasVersions with the newest version it saw.
const catalogArb = fc.uniqueArray(familyArb, { minLength: 1, maxLength: 3, selector: (entry) => entry.family }).map((families) => {
	const models: CatalogModel[] = [];
	for (const { family, versions, dated, alias, contextAlias, unavailable } of families) {
		const name = title(family);
		const start = models.length;
		for (const [major, minor] of versions) {
			models.push({ id: `claude-${family}-${major}-${minor}${dated ? "-20260901" : ""}`, label: `Claude ${name} ${major}.${minor}` });
		}
		const [major, minor] = [...versions].sort((a, b) => b[0] - a[0] || b[1] - a[1])[0];
		if (alias) models.push({ id: family, label: `${name} ${major}.${minor}` });
		if (contextAlias) models.push({ id: `${family}[1m]`, label: `${name} ${major}.${minor} (1M context)` });
		for (const index of unavailable) {
			const model = models[start + (index % (models.length - start))];
			model.unavailableReason = "Needs a newer Claude Code";
		}
	}
	return models;
});

const pickerArb = catalogArb.chain((catalog) => fc.record({
	catalog: fc.constant(catalog),
	chosen: fc.option(fc.constantFrom(...catalog.map((model) => model.id)), { nil: undefined }),
}));

// AgentSwitchPicker: a catalog model by its display label (otherAgentSource), then the
// Claude list (claudeOrder over mergeSameNamedModels).
function claudeRows(catalog: CatalogModel[], chosen?: string): Row[] {
	const listed: Row[] = catalog.map((model) => ({ ...model, label: readableModelLabel(agentModelDisplayLabel("claude-code", model.label)) }));
	const { current, other } = splitClaudeModels(mergeSameNamedModels(listed, chosen));
	return [...current, ...other];
}

const reaches = (row: Row) => [row.id, ...(row.aliases ?? [])];

// Found failing at bf71e3ffec^, the parent of #7370's fix: the alias and its concrete model
// both read "Opus 5.5".
const ONCE_REGRESSIONS: Array<[{ catalog: CatalogModel[]; chosen?: string }]> = [
	[{ catalog: [{ id: "claude-fable-4-7", label: "Claude Fable 4.7" }, { id: "fable", label: "Fable 4.7" }], chosen: undefined }],
	[{ catalog: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }, { id: "opus", label: "Opus 5.5" }], chosen: "opus" }],
];

describe("the Claude model picker lists each model once", () => {
	it("rows read differently, and every id still reaches its row", () => {
		fc.assert(fc.property(pickerArb, ({ catalog, chosen }) => {
			const rows = claudeRows(catalog, chosen);
			const labels = rows.map((row) => row.label);
			expect(new Set(labels).size, labels.join(" | ")).toBe(labels.length);
			const reached = rows.flatMap(reaches);
			expect(reached.sort()).toEqual(catalog.map((model) => model.id).sort());
			if (chosen) expect(rows.some((row) => reaches(row).includes(chosen))).toBe(true);
		}), { numRuns: 300, examples: ONCE_REGRESSIONS });
	});
});

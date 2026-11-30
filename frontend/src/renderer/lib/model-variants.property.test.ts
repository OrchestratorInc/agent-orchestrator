import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { collapseModelVariants, listsModelVariants } from "./model-variants";

// Cursor lists a catalog entry per model and setting, Antigravity (agy) one per model and
// effort. Pickers show `listsModelVariants(harness) ? collapseModelVariants(models) : models`
// and must show each model once, by its own name (#8933: agy listed every model three or
// four times).

type Base = { id: string; name: string };
type Entry = { id: string; label: string };

const BASES: Base[] = [
	{ id: "claude-opus-5-5", name: "Claude Opus 5.5" },
	{ id: "claude-4.6-opus", name: "Claude Opus 4.6" },
	{ id: "gpt-5.5", name: "GPT-5.5" },
	{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
	// A model of its own, not GPT-5.3 Codex at Max effort.
	{ id: "gpt-5.3-codex-max", name: "GPT-5.3 Codex Max" },
	{ id: "gemini-4-neon", name: "Gemini 4 Neon" },
	{ id: "grok-5", name: "Grok 5" },
	{ id: "composer-2", name: "Composer 2" },
];

// Effort as each agent spells it in the id and the label.
const AGY_EFFORTS = [["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "XHigh"]] as const;
const CURSOR_EFFORTS = [["low", "Low"], ["medium", "Medium"], ["high", "High"], ["extra-high", "Extra High"], ["max", "Max"]] as const;

// "gpt-5.3-codex" at Max effort would spell the Codex Max model's id; no catalog has both.
const effortsFor = <T extends readonly (readonly [string, string])[]>(base: Base, efforts: T) =>
	efforts.filter(([id]) => !(id === "max" && base.id.endsWith("-codex")));

// agy: "<base>-<effort>" labeled "<name> (<Effort>)", sometimes beside the plain "<base>".
const agyModelArb = (base: Base) => fc.record({
	efforts: fc.subarray([...effortsFor(base, AGY_EFFORTS)], { minLength: 1 }),
	plain: fc.boolean(),
}).map(({ efforts, plain }): Entry[] => [
	...(plain ? [{ id: base.id, label: base.name }] : []),
	...efforts.map(([id, label]) => ({ id: `${base.id}-${id}`, label: `${base.name} (${label})` })),
]);

// Cursor: setting suffixes in any id order; the label names them effort, thinking, fast.
const cursorVariantArb = (base: Base) => fc.record({
	effort: fc.option(fc.constantFrom(...effortsFor(base, CURSOR_EFFORTS)), { nil: undefined }),
	thinking: fc.boolean(),
	fast: fc.boolean(),
	order: fc.constantFrom([0, 1, 2], [1, 0, 2], [0, 2, 1], [2, 1, 0]),
});
const cursorModelArb = (base: Base) => fc.record({
	variants: fc.uniqueArray(cursorVariantArb(base), { minLength: 1, maxLength: 5, selector: (v) => `${v.effort?.[0]}|${v.thinking}|${v.fast}` }),
	oneM: fc.boolean(),
}).map(({ variants, oneM }): Entry[] => variants.map(({ effort, thinking, fast, order }) => {
	const suffixes = [effort?.[0], thinking ? "thinking" : undefined, fast ? "fast" : undefined];
	const idParts = order.map((index) => suffixes[index]).filter(Boolean);
	const words = [base.name, oneM ? "1M" : undefined, effort?.[1], thinking ? "Thinking" : undefined, fast ? "Fast" : undefined].filter(Boolean);
	return { id: [base.id, ...idParts].join("-"), label: words.join(" ") };
}));

const catalogArb = fc.constantFrom("agy", "cursor").chain((harness) =>
	fc.shuffledSubarray(BASES, { minLength: 1, maxLength: 4 }).chain((bases) =>
		fc.tuple(...bases.map((base) => (harness === "agy" ? agyModelArb(base) : cursorModelArb(base)))).map((entries) => ({
			harness,
			bases,
			models: entries.flat(),
		}))));

type Row = { id: string; label: string; variants?: Array<{ id: string }> };
const pickerRows = (harness: string, models: Entry[]): Row[] => (listsModelVariants(harness) ? collapseModelVariants(models) : models);
const idsOf = (row: Row) => row.variants?.map((variant) => variant.id) ?? [row.id];

// Found failing at 1f49b466ba^, the parent of #8933's fix, where agy's catalog was not
// folded: one model at one effort is named with the effort, and at two it shows twice.
const ONCE_REGRESSIONS: Array<[{ harness: string; bases: Base[]; models: Entry[] }]> = [
	[{ harness: "agy", bases: [{ id: "gpt-5.5", name: "GPT-5.5" }], models: [{ id: "gpt-5.5-xhigh", label: "GPT-5.5 (XHigh)" }] }],
	[{
		harness: "agy",
		bases: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }],
		models: [{ id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" }, { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" }],
	}],
];

describe("variant catalogs list each model once", () => {
	it("one row per model, named as the model, holding every one of its ids", () => {
		fc.assert(fc.property(catalogArb, ({ harness, bases, models }) => {
			const rows = pickerRows(harness, models);
			expect(rows.map((row) => row.label).sort()).toEqual(bases.map((base) => base.name).sort());
			const held = rows.flatMap(idsOf);
			expect(held.sort()).toEqual(models.map((model) => model.id).sort());
		}), { numRuns: 300, examples: ONCE_REGRESSIONS });
	});
});

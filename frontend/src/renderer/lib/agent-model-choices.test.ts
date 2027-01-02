// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	claudeChoiceModel,
	cloudDefaultModel,
	cloudModelLabel,
	filterDisabledModels,
	foldClaudeAliasDefault,
	mergeSameNamedModels,
	offeredCatalogModels,
	recordedModelName,
	splitClaudeModels,
	withoutLocalAvailability,
} from "./agent-model-choices";

type TestModel = { id: string; label: string; isDefault?: boolean; requiresVersion?: string; unavailableReason?: string };
const model = (label: string, id = label.toLowerCase().replace(/[ .]/g, "-"), extra: { isDefault?: boolean } = {}): TestModel => ({
	id,
	label,
	...extra,
});

describe("splitClaudeModels", () => {
	it("leads with the newest model of each family in Fable, Opus, Sonnet, Haiku order", () => {
		const { current, other } = splitClaudeModels(
			["Opus 4.9", "Haiku 4.5", "Opus 4.10", "Sonnet 5", "Opus 5.5", "Fable 5.1", "Fable 5"].map((label) => model(label)),
		);
		expect(current.map((item) => item.label)).toEqual(["Fable 5.1", "Opus 5.5", "Sonnet 5", "Haiku 4.5"]);
		expect(other.map((item) => item.label)).toEqual(["Fable 5", "Opus 4.10", "Opus 4.9"]);
	});

	it("reads versions from provider IDs, ignoring snapshot dates and suffixes", () => {
		const ids = [
			"us.anthropic.claude-opus-4-5-v1:0",
			"claude-opus-4-8-20260101",
			"us.anthropic.claude-opus-5-5-v1:0",
		];
		const { current, other } = splitClaudeModels(ids.map((id) => model(id, id)));
		expect(current.map((item) => item.id)).toEqual(["us.anthropic.claude-opus-5-5-v1:0"]);
		expect(other.map((item) => item.id)).toEqual(["claude-opus-4-8-20260101", "us.anthropic.claude-opus-4-5-v1:0"]);
	});

	it("keeps models without a family version in the current list", () => {
		const { current, other } = splitClaudeModels([model("Opus (1M context)", "opus[1m]"), model("Opus 5.5"), model("My gateway model", "gw")]);
		expect(current.map((item) => item.label)).toEqual(["Opus 5.5", "Opus (1M context)", "My gateway model"]);
		expect(other).toEqual([]);
	});

	// Fallback aliases now carry the version discovery resolved, so a context
	// variant of the newest Opus must stay a current choice, not an older one.
	it("keeps a versioned context variant alongside its family's newest model", () => {
		const aliases = [model("Sonnet 5.5", "sonnet"), model("Fable 5.1", "fable"), model("Opus 5.5", "opus"), model("Haiku 5.5", "haiku"), model("Opus 5.5 (1M context)", "opus[1m]")];
		const { current, other } = splitClaudeModels(aliases);
		expect(current.map((item) => item.id)).toEqual(["fable", "opus", "opus[1m]", "sonnet", "haiku"]);
		expect(other).toEqual([]);
	});
});

describe("mergeSameNamedModels", () => {
	it("lists a model reached by two ids once, keeping the chosen id", () => {
		const models = [model("Fable 5.1", "fable"), model("Opus 5.5", "opus"), model("Sonnet 5.5"), model("Opus 5.5", "claude-opus-5-5")];
		const merged = mergeSameNamedModels(models, "claude-opus-5-5");
		expect(merged.map((item) => item.id)).toEqual(["fable", "sonnet-5-5", "claude-opus-5-5"]);
		expect(merged.find((item) => item.id === "claude-opus-5-5")).toMatchObject({ aliases: ["opus"] });
		// With nothing chosen, the first listing stays.
		expect(mergeSameNamedModels(models).map((item) => item.id)).toEqual(["fable", "opus", "sonnet-5-5"]);
	});

	it("keeps the row a chosen alias already folded into", () => {
		const models = [{ ...model("Opus 5.5", "opus"), aliases: ["default"] }, model("Opus 5.5", "claude-opus-5-5")];
		const merged = mergeSameNamedModels(models, "default");
		expect(merged).toEqual([{ id: "opus", label: "Opus 5.5", aliases: ["default", "claude-opus-5-5"] }]);
	});

	it("with nothing chosen, keeps a twin the installed CLI can run", () => {
		const gated = { ...model("Opus 5.5", "claude-opus-5-5"), unavailableReason: "Requires Claude Code 2.2" };
		const merged = mergeSameNamedModels([gated, model("Opus 5.5", "opus")]);
		expect(merged).toEqual([{ id: "opus", label: "Opus 5.5", aliases: ["claude-opus-5-5"] }]);
	});

	it("keeps distinct names, context variants, and the same name under different groups", () => {
		const models = [
			model("Opus 5.5"), model("Opus 5.5 (1M context)", "opus[1m]"),
			{ ...model("GPT-6", "openai/gpt-6"), group: "OpenAI" }, { ...model("GPT-6", "codex/gpt-6"), group: "Codex" },
		];
		expect(mergeSameNamedModels(models).map((item) => item.id)).toEqual(["opus-5-5", "opus[1m]", "openai/gpt-6", "codex/gpt-6"]);
	});
});

describe("foldClaudeAliasDefault", () => {
	it("marks the newest model of the configured alias family as the default instead of listing the alias", () => {
		const alias = model("Sonnet", "sonnet", { isDefault: true });
		const folded = foldClaudeAliasDefault([model("Sonnet 4.6"), model("Sonnet 5.5"), model("Opus 5.5"), alias]);
		expect(folded.map((item) => item.id)).toEqual(["sonnet-4-6", "sonnet-5-5", "opus-5-5"]);
		expect(folded.find((item) => item.isDefault)?.label).toBe("Sonnet 5.5");
		const noSibling = [alias, model("Opus 5.5")];
		expect(foldClaudeAliasDefault(noSibling)).toBe(noSibling);
	});

	it("never folds a configured alias into a context variant", () => {
		const models = [model("Opus 5.5", "opus", { isDefault: true }), model("Opus 5.5 (1M context)", "opus[1m]"), model("Sonnet 5.5", "sonnet")];
		expect(foldClaudeAliasDefault(models)).toBe(models);
	});

	it("keeps the alias as the default when this CLI cannot run the family's newest model", () => {
		const alias = model("Opus", "opus", { isDefault: true });
		const gated = { ...model("Opus 5.5"), unavailableReason: "Requires Claude Code 2.1.280 or newer." };
		// Folding into Opus 4.6 would pin a cloud worker that can run 5.5 to the older model.
		const models = [model("Opus 4.6"), gated, alias];
		expect(foldClaudeAliasDefault(models)).toBe(models);
	});
});

describe("withoutLocalAvailability", () => {
	it("clears the local CLI's availability marks and keeps an unmarked list as is", () => {
		const plain = [model("Sonnet 5.5")];
		expect(withoutLocalAvailability(plain)).toBe(plain);
		const gated = { ...model("Opus 5.5"), requiresVersion: "2.1.280", unavailableReason: "Requires Claude Code 2.1.280 or newer." };
		const [cleared] = withoutLocalAvailability([gated]);
		expect(cleared?.unavailableReason).toBeUndefined();
		expect(cleared?.requiresVersion).toBeUndefined();
		expect(cleared?.id).toBe("opus-5-5");
	});
});

describe("filterDisabledModels", () => {
	const catalog = [{ id: "a" }, { id: "b" }, { id: "c" }];

	it("offers every model when nothing is switched off", () => {
		expect(filterDisabledModels(catalog, undefined)).toEqual({ models: catalog, narrowed: false });
		expect(filterDisabledModels(catalog, []).models).toBe(catalog);
		expect(filterDisabledModels(catalog, ["gone"])).toEqual({ models: catalog, narrowed: false });
	});

	it("leaves out switched-off models but keeps the ones already in use, in catalog order", () => {
		expect(filterDisabledModels(catalog, ["b"])).toEqual({ models: [{ id: "a" }, { id: "c" }], narrowed: true });
		expect(filterDisabledModels(catalog, ["b", "c"], ["b", undefined]).models.map((item) => item.id)).toEqual(["a", "b"]);
	});

	it("falls back to the full catalog when every model is switched off", () => {
		expect(filterDisabledModels(catalog, ["a", "b", "c"])).toEqual({ models: catalog, narrowed: false });
		const locked = [{ id: "a" }, { id: "b", unavailableReason: "Needs Google AI Pro or Ultra" }];
		expect(filterDisabledModels(locked, ["a"])).toEqual({ models: locked, narrowed: false });
	});

	it("matches entries through modelID", () => {
		const aliases = [{ id: "opus" }, { id: "sonnet" }];
		expect(filterDisabledModels(aliases, ["claude-opus-5-5"], [], (item) => `claude-${item.id}-5-5`).models).toEqual([{ id: "sonnet" }]);
	});

	it("hides a folded model once every effort's own saved id is switched off", () => {
		const folded = [{ id: "gemini-4-neon", efforts: ["low", "high"] }, { id: "claude-4.6-opus-thinking", efforts: ["high", "max"] }, { id: "gpt-5.5", efforts: ["medium", "xhigh"] }];
		expect(filterDisabledModels(folded, ["gemini-4-neon-low", "gemini-4-neon-high", "claude-4.6-opus-high-thinking"]).models.map((item) => item.id))
			.toEqual(["claude-4.6-opus-thinking", "gpt-5.5"]);
		expect(filterDisabledModels(folded, ["gpt-5.5-extra-high", "claude-4.6-opus-high-thinking", "claude-4.6-opus-max-thinking"]).models.map((item) => item.id))
			.toEqual(["gemini-4-neon", "gpt-5.5"]);
	});
});

describe("claudeChoiceModel", () => {
	const catalog = [model("Claude Opus 5.5", "claude-opus-5-5"), model("Claude Opus 4.9", "claude-opus-4-9"), model("Claude Sonnet 5.5", "claude-sonnet-5-5")];

	it("maps a family alias to its newest model and an id to itself", () => {
		const choiceModel = claudeChoiceModel(catalog)!;
		expect(choiceModel("opus")?.id).toBe("claude-opus-5-5");
		expect(choiceModel("sonnet[1m]")).toBeUndefined();
		expect(choiceModel("claude-opus-4-9")?.id).toBe("claude-opus-4-9");
		expect(choiceModel("default")).toBeUndefined();
		expect(claudeChoiceModel([])).toBeUndefined();
	});

	it("maps an alias by the name Claude gives it, which can be an older model", () => {
		const choiceModel = claudeChoiceModel([...catalog, model("Claude Haiku 5.5", "claude-haiku-5-5"), model("Claude Haiku 4.5", "claude-haiku-4-5-20251001")])!;
		expect(choiceModel("haiku", "Haiku 4.5")?.id).toBe("claude-haiku-4-5-20251001");
		expect(choiceModel("opus", "Opus 5.5")?.id).toBe("claude-opus-5-5");
		expect(choiceModel("haiku", "Haiku 4.1")).toBeUndefined();
	});
});

describe("cloudModelLabel", () => {
	const cloud = (id: string, displayName: string, description?: string) => ({ id, displayName, description });

	it("names a Claude alias by the model its own list describes, which can be older than this computer's", () => {
		expect(cloudModelLabel("claude-code", cloud("haiku", "Haiku", "Haiku 4.5 · Fastest for quick answers"))).toBe("Haiku 4.5");
		expect(cloudModelLabel("claude-code", cloud("opus", "Opus", "Opus 5.5 · Most capable for complex work"))).toBe("Opus 5.5");
		expect(cloudModelLabel("claude-code", cloud("sonnet[1m]", "Sonnet (1M context)", "Sonnet 4.6 with 1M context · Billed as extra usage"))).toBe("Sonnet 4.6 (1M context)");
		expect(cloudModelLabel("claude-code", cloud("opus", "Claude Opus", "Claude Opus 5 · Best for everyday tasks"))).toBe("Claude Opus 5");
	});

	it("keeps a name that has a version, a placeholder, and one its description does not explain", () => {
		expect(cloudModelLabel("claude-code", cloud("haiku", "Haiku 4.5", "Haiku 5.5 · Fastest"))).toBe("Haiku 4.5");
		expect(cloudModelLabel("claude-code", cloud("claude-opus-5", "Claude Opus 5"))).toBe("Claude Opus 5");
		expect(cloudModelLabel("claude-code", cloud("default", "Default (recommended)", "Opus 5.5 · Most capable"))).toBe("Default (recommended)");
		expect(cloudModelLabel("claude-code", cloud("haiku", "Haiku", "Fastest for quick answers"))).toBe("Haiku");
		expect(cloudModelLabel("claude-code", cloud("opus", "Opus", "Sonnet 4.6 · Best for everyday tasks"))).toBe("Opus");
	});

	it("leaves other agents' names as their list gives them", () => {
		expect(cloudModelLabel("codex", cloud("gpt-6-luna", "Luna", "Haiku 4.5 · not a Claude model"))).toBe("Luna");
	});
});

describe("cloudDefaultModel", () => {
	const offered = [model("Opus 5", "claude-opus-5"), model("Opus 5.5 (1M context)", "opus[1m]"), model("Claude Opus 5.5", "claude-opus-5-5"), model("Opus 5.5", "opus"), model("Sonnet 4.6", "sonnet")];

	it("is the model the catalog marks, when it is offered", () => {
		expect(cloudDefaultModel([{ id: "sonnet", default: true }], offered)?.id).toBe("sonnet");
		expect(cloudDefaultModel([{ id: "haiku", default: true }], offered)).toBeUndefined();
		expect(cloudDefaultModel([{ id: "opus", default: false }], offered)).toBeUndefined();
	});

	it("reads a placeholder default as the alias for the model it describes, context variant included", () => {
		expect(cloudDefaultModel([{ id: "default", description: "Opus 5.5 · Most capable", default: true }], offered)?.id).toBe("opus");
		expect(cloudDefaultModel([{ id: "default", description: "Opus 5.5 with 1M context · Most capable", default: true }], offered)?.id).toBe("opus[1m]");
		expect(cloudDefaultModel([{ id: "default", description: "Use the recommended model", default: true }], offered)).toBeUndefined();
	});
});

describe("Claude context variant selection", () => {
	it("keeps each exact alias on its own Settings switch", () => {
		const catalog = [model("Opus 5.5", "opus"), model("Opus 5.5 (1M context)", "opus[1m]"), model("Sonnet 5.5", "sonnet")];
		const resolve = claudeChoiceModel(catalog)!;
		const offered = (disabled: string) => filterDisabledModels(catalog, [disabled], [], (item) => resolve(item.id)?.id ?? item.id).models.map((item) => item.id);
		expect(resolve("OPUS[1M]")?.id).toBe("opus[1m]");
		expect(offered("opus")).toEqual(["opus[1m]", "sonnet"]);
		expect(offered("opus[1m]")).toEqual(["opus", "sonnet"]);
	});

	it("resolves family aliases only to the same context variant", () => {
		const catalog = [
			model("Claude Opus 5.5 (1M context)", "claude-opus-5-5[1m]"),
			model("Claude Opus 4.9 (1M context)", "claude-opus-4-9[1m]"),
			model("Claude Opus 5.5", "claude-opus-5-5"),
			model("Claude Sonnet 5.5 (1M context)", "claude-sonnet-5-5-long"),
		];
		const resolve = claudeChoiceModel(catalog)!;
		expect(resolve("opus")?.id).toBe("claude-opus-5-5");
		expect(resolve("opus[1m]")?.id).toBe("claude-opus-5-5[1m]");
		expect(resolve("sonnet[1m]")?.id).toBe("claude-sonnet-5-5-long");
		expect(resolve("sonnet")).toBeUndefined();
		expect(resolve("opus[2m]")).toBeUndefined();
		expect(resolve("claude-opus-4-9[1m]")?.id).toBe("claude-opus-4-9[1m]");
	});
});

describe("offeredCatalogModels", () => {
	const pi = {
		configuredProviders: ["openai-codex"],
		models: [
			{ id: "openai-codex/gpt-5.5", provider: "openai-codex" },
			{ id: "openai-codex/gpt-6-sol", provider: "openai-codex" },
			{ id: "openrouter/aion-labs/aion-3.5", provider: "openrouter" },
		],
	};

	it("offers only the providers the agent has credentials for, as its own session does", () => {
		expect(offeredCatalogModels(pi, undefined).map((m) => m.id)).toEqual(["openai-codex/gpt-5.5", "openai-codex/gpt-6-sol"]);
	});

	it("leaves out the models switched off in Settings", () => {
		expect(offeredCatalogModels(pi, ["openai-codex/gpt-5.5"]).map((m) => m.id)).toEqual(["openai-codex/gpt-6-sol"]);
	});

	it("offers only what OpenCode lists it can run, not every model it knows of", () => {
		const opencode = {
			models: [
				{ id: "opencode/big-pickle", provider: "opencode" },
				{ id: "opencode/claude-opus", provider: "opencode" },
				{ id: "openrouter/anthropic/claude-haiku", provider: "openrouter" },
			],
			runnableModels: ["opencode/big-pickle"],
		};
		expect(offeredCatalogModels(opencode, undefined).map((m) => m.id)).toEqual(["opencode/big-pickle"]);
		// A model already picked stays, so the picker still names it.
		expect(offeredCatalogModels(opencode, undefined, ["opencode/claude-opus"]).map((m) => m.id))
			.toEqual(["opencode/big-pickle", "opencode/claude-opus"]);
	});

	it("offers the whole catalog when no configured provider has a model", () => {
		expect(offeredCatalogModels({ ...pi, configuredProviders: [] }, undefined)).toHaveLength(3);
		expect(offeredCatalogModels({ ...pi, configuredProviders: ["anthropic"] }, undefined)).toHaveLength(3);
	});
});

describe("recordedModelName", () => {
	// Claude Code's catalog as the daemon serves it: alphabetical, so each
	// family's oldest model comes first, then the configured alias.
	const claudeCatalog = [
		model("Claude Fable 5", "claude-fable-5"),
		model("Claude Fable 5.1", "claude-fable-5-1"),
		model("Claude Fable 5.2", "claude-fable-5-2"),
		model("Claude Haiku 4.5", "claude-haiku-4-5-20251001"),
		model("Claude Haiku 5.5", "claude-haiku-5-5"),
		model("Claude Opus 4.5", "claude-opus-4-5-20251101"),
		model("Claude Opus 5.5", "claude-opus-5-5"),
		model("Claude Sonnet 4.6", "claude-sonnet-4-6"),
		model("Claude Sonnet 5.5", "claude-sonnet-5-5"),
	];

	it("names a Claude family alias by its family's newest model", () => {
		expect(recordedModelName("claude-code", "fable", claudeCatalog)).toBe("Fable 5.2");
		expect(recordedModelName("claude-code", "opus", claudeCatalog)).toBe("Opus 5.5");
		expect(recordedModelName("claude-code", "opus[1m]", claudeCatalog)).toBe("Opus 5.5");
		expect(recordedModelName("claude-code", "sonnet", claudeCatalog)).toBe("Sonnet 5.5");
		expect(recordedModelName("claude-code", "haiku", claudeCatalog)).toBe("Haiku 5.5");
	});

	it("names an agent's per-effort id by the model the daemon folded it into", () => {
		const folded = [{ id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "high"], defaultEffort: "high" }];
		expect(recordedModelName("agy", "gemini-4-neon-high", folded)).toBe("Gemini 4 Neon");
	});

	it("names a recorded id by its own catalog entry", () => {
		expect(recordedModelName("claude-code", "claude-haiku-4-5-20251001", claudeCatalog)).toBe("Haiku 4.5");
	});
});

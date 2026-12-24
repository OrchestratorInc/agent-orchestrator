// @vitest-environment node
import { describe, expect, it } from "vitest";
import { collapseModelVariants, findModelVariant, groupModelsByVendor, modelEffortVariantId, modelGroupLabel, pickModelVariant, providerQualifiedChoice, readableModelLabel, splitVariantEffort } from "./model-variants";

// Shapes taken from a real Cursor catalog.
const catalog = [
	{ id: "auto", label: "Auto" },
	{ id: "claude-opus-4-7-xhigh", label: "Claude Opus 4.7 1M" },
	{ id: "claude-opus-4-7-xhigh-fast", label: "Claude Opus 4.7 1M Fast" },
	{ id: "claude-opus-4-7-high", label: "Claude Opus 4.7 1M High" },
	{ id: "claude-opus-4-7-thinking-high", label: "Claude Opus 4.7 1M High Thinking" },
	{ id: "claude-opus-4-7-thinking-high-fast", label: "Claude Opus 4.7 1M High Thinking Fast" },
	{ id: "claude-opus-4-7-low", label: "Claude Opus 4.7 1M Low" },
	{ id: "claude-4.6-opus-max-thinking", label: "Claude Opus 4.6 1M Max Thinking" },
	{ id: "claude-4.6-opus-high", label: "Claude Opus 4.6 1M" },
	{ id: "gpt-5.3-codex", label: "Codex 5.3" },
	{ id: "gpt-5.3-codex-high", label: "Codex 5.3 High" },
	{ id: "gpt-5.3-codex-fast", label: "Codex 5.3 Fast" },
	{ id: "gpt-5.5-extra-high", label: "GPT-5.5 1M Extra High" },
	{ id: "gpt-5.5-medium", label: "GPT-5.5 1M" },
	{ id: "gemini-3-flash", label: "Gemini 3 Flash" },
	{ id: "glm-5.2-high", label: "GLM 5.2" },
	{ id: "glm-5.2-max", label: "GLM 5.2 Max" },
	{ id: "grok-4.7-high-fast", label: "Grok 4.7  High Fast​​" },
];

describe("collapseModelVariants", () => {
	const families = collapseModelVariants(catalog);
	const family = (id: string) => families.find((entry) => entry.id === id);

	it("lists each model once, under its maker, without the setting words", () => {
		expect(families.map((entry) => `${entry.group}: ${entry.label}`)).toEqual([
			"Cursor: Auto",
			"Anthropic: Claude Opus 4.7",
			"Anthropic: Claude Opus 4.6",
			"OpenAI: Codex 5.3",
			"OpenAI: GPT-5.5",
			"Google: Gemini 3 Flash",
			"Z.ai: GLM 5.2",
			"xAI: Grok 4.7",
		]);
	});

	it("turns the settings in an id into effort, thinking and speed", () => {
		const opus = family("claude-opus-4-7");
		expect(opus?.efforts).toEqual(["low", "high", "xhigh"]);
		expect(opus?.hasFast).toBe(true);
		expect(opus?.hasThinkingChoice).toBe(true);
		expect(opus?.defaultVariant.id).toBe("claude-opus-4-7-xhigh");
		expect(family("gpt-5.5")?.efforts).toEqual(["medium", "xhigh"]);
		expect(family("gemini-3-flash")?.efforts).toEqual([]);
		// A bare id takes the level its siblings leave free.
		expect(family("gpt-5.3-codex")?.efforts).toEqual(["medium", "high"]);
		expect(family("gpt-5.3-codex")?.defaultVariant.id).toBe("gpt-5.3-codex");
	});

	it("keeps Codex Max apart from Codex", () => {
		const models = collapseModelVariants([
			{ id: "gpt-5.1-codex", label: "GPT-5.1 Codex" },
			{ id: "gpt-5.1-codex-max", label: "GPT-5.1 Codex Max" },
			{ id: "gpt-5.1-codex-max-high", label: "GPT-5.1 Codex Max High" },
		]);
		expect(models.map((entry) => entry.id)).toEqual(["gpt-5.1-codex", "gpt-5.1-codex-max"]);
		expect(models.map((entry) => entry.label)).toEqual(["GPT-5.1 Codex", "GPT-5.1 Codex Max"]);
		expect(models[0]?.efforts).not.toContain("max");
		expect(models[1]?.variants.map((variant) => variant.id)).toEqual(["gpt-5.1-codex-max", "gpt-5.1-codex-max-high"]);
	});

	it("finds a variant and the nearest one to a wanted setting", () => {
		const found = findModelVariant(families, "claude-opus-4-7-thinking-high-fast");
		expect(found?.family.id).toBe("claude-opus-4-7");
		expect(found?.variant).toMatchObject({ effort: "high", thinking: true, fast: true });
		const opus = family("claude-opus-4-7")!;
		expect(pickModelVariant(opus, { effort: "high", thinking: true, fast: false }).id).toBe("claude-opus-4-7-thinking-high");
		// No fast low variant exists, so effort wins and speed gives way.
		expect(pickModelVariant(opus, { effort: "low", thinking: false, fast: true }).id).toBe("claude-opus-4-7-low");
	});

	it("groups a plain model list by vendor", () => {
		const models = [
			{ id: "claude-opus-4-8", label: "Claude Opus 4.8" },
			{ id: "gpt-5.5", label: "GPT-5.5" },
			{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
		];
		expect(groupModelsByVendor(models).map((model) => [model.id, model.group])).toEqual([
			["claude-opus-4-8", "Anthropic"],
			["claude-sonnet-5-5", "Anthropic"],
			["gpt-5.5", "OpenAI"],
		]);
	});

	it("names a routed model by its last part", () => {
		expect(readableModelLabel("openrouter/anthropic/claude-haiku-4.5")).toBe("Claude Haiku 4.5");
	});
});

// Shapes taken from `agy models` (Antigravity 1.5).
describe("collapseModelVariants for Antigravity", () => {
	const families = collapseModelVariants([
		{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
		{ id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
		{ id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
		{ id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
		{ id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
		{ id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
		{ id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
		{ id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
		{ id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
		{ id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" },
	]);
	const family = (id: string) => families.find((entry) => entry.id === id);

	it("lists each model once with its levels as efforts, low first", () => {
		expect(families.map((entry) => `${entry.group}: ${entry.label}`)).toEqual([
			"Google: Gemini 4 Neon",
			"Google: Orchestrator (Neon)",
			"Google: Orchestrator (Carbon)",
			"Anthropic: Claude Opus 5.5",
			"OpenAI: GPT-OSS 120B",
		]);
		expect(family("gemini-4-neon")?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
		expect(family("claude-opus-5-5")?.efforts).toEqual(["low", "medium", "high"]);
		expect(family("gemini-pro-orchestrator")?.efforts).toEqual([]);
	});

	it("starts a model at High and sends the variant id for a picked level", () => {
		const opus = family("claude-opus-5-5")!;
		expect(opus.defaultVariant.id).toBe("claude-opus-5-5-high");
		expect(pickModelVariant(opus, { ...opus.defaultVariant, effort: "low" }).id).toBe("claude-opus-5-5-low");
		expect(findModelVariant(families, "claude-opus-5-5-medium")?.variant.effort).toBe("medium");
		expect(family("gpt-oss-120b")?.defaultVariant.id).toBe("gpt-oss-120b-medium");
	});
});

describe("providerQualifiedChoice", () => {
	it("formats provider headings independently of harness-specific group suppression", () => {
		expect(modelGroupLabel("opencode", "opencode")).toBeUndefined();
		expect(modelGroupLabel("managed:kimi-code", "kimi")).toBeUndefined();
		expect(modelGroupLabel("opencode-go", "pi")).toBe("OpenCode Go");
		expect(modelGroupLabel("OpenRouter Custom", "pi")).toBe("OpenRouter Custom");
		expect(providerQualifiedChoice({ value: "opencode/model", name: "Model" }, "opencode"))
			.toMatchObject({ group: "opencode", groupName: "OpenCode" });
	});

	it("names a running Pi's model as its catalog does, under its provider", () => {
		expect(providerQualifiedChoice({ value: "openai-codex/gpt-6.1-sol", name: "openai-codex/GPT-6.1 Sol" }, "pi"))
			.toEqual({ value: "openai-codex/gpt-6.1-sol", name: "GPT-6.1 Sol", group: "OpenAI Codex" });
		expect(providerQualifiedChoice({ value: "openai-codex/gpt-5.5", name: "openai-codex/gpt-5.5" }, "pi").name).toBe("GPT-5.5");
	});

	it("leaves a choice alone that is already grouped or not named by its provider", () => {
		const grouped = { value: "anthropic/claude-opus", name: "anthropic/claude-opus", group: "Anthropic" };
		expect(providerQualifiedChoice(grouped, "pi")).toBe(grouped);
		const plain = { value: "anthropic/claude-opus", name: "Claude Opus" };
		expect(providerQualifiedChoice(plain, "pi")).toBe(plain);
	});

	it.each(["opencode", "opencode-v2"])("keeps %s provider identities even when model names match", (harness) => {
		for (const [provider, groupName] of [
			["opencode", "OpenCode"],
			["opencode-go", "OpenCode Go"],
			["opencode-zen", "OpenCode Zen"],
			["zai-coding-plan", "Z.ai Coding Plan"],
			["custom-provider", "Custom Provider"],
		]) {
			const choice = { value: `${provider}/deepseek-v4-flash`, name: "DeepSeek V4 Flash" };
			expect(providerQualifiedChoice(choice, harness)).toEqual({ ...choice, group: provider, groupName });
			expect(providerQualifiedChoice({ ...choice, name: `${provider}/${choice.name}` }, harness))
				.toEqual({ ...choice, group: provider, groupName });
		}
	});

	it.each(["opencode", "opencode-v2"])("preserves %s's own provider grouping", (harness) => {
		const choice = { value: "opencode-go/deepseek-v4-flash", name: "DeepSeek V4 Flash", group: "go", groupName: "OpenCode Go" };
		expect(providerQualifiedChoice(choice, harness)).toBe(choice);
	});
});

describe("a catalog the daemon already folded", () => {
	const folded = [
		{ id: "auto", label: "Auto" },
		{ id: "claude-4.6-opus-thinking", label: "Claude Opus 4.6 Thinking", efforts: ["high", "max"], defaultEffort: "high" },
		{ id: "claude-4.6-opus", label: "Claude Opus 4.6", efforts: ["high"], defaultEffort: "high" },
		{ id: "gpt-5.5", label: "GPT-5.5", efforts: ["medium", "xhigh"], defaultEffort: "medium" },
		{ id: "gpt-5.5-fast", label: "GPT-5.5 Fast", efforts: ["xhigh"], defaultEffort: "xhigh" },
	];
	const families = collapseModelVariants(folded);
	const family = (id: string) => families.find((entry) => entry.id === id)!;

	it("offers each listed effort once, named as the agent takes it, without folding the efforts again", () => {
		expect(families.map((entry) => entry.label)).toEqual(["Auto", "Claude Opus 4.6", "GPT-5.5"]);
		expect(family("claude-4.6-opus").efforts).toEqual(["high", "max"]);
		expect(family("claude-4.6-opus").hasThinkingChoice).toBe(true);
		expect(family("claude-4.6-opus").defaultVariant.id).toBe("claude-4.6-opus-high");
		expect(pickModelVariant(family("gpt-5.5"), { effort: "xhigh", fast: true })).toMatchObject({ id: "gpt-5.5-xhigh-fast", source: "gpt-5.5-fast" });
		expect(family("gpt-5.5").defaultVariant).toMatchObject({ id: "gpt-5.5-medium", source: "gpt-5.5" });
	});

	it("finds a session saved on the agent's own variant id", () => {
		expect(findModelVariant(families, "claude-4.6-opus-max-thinking")?.variant.id).toBe("claude-4.6-opus-thinking-max");
		expect(findModelVariant(families, "gpt-5.5-extra-high")?.variant.id).toBe("gpt-5.5-xhigh");
		expect(findModelVariant(families, "gpt-5.5")?.variant.id).toBe("gpt-5.5-medium");
	});

	it("keeps each folded model's own default and finds it by that model's id", () => {
		const thinkingOnly = collapseModelVariants([
			{ id: "claude-opus-4-7-thinking", label: "Claude Opus 4.7 Thinking", efforts: ["low", "high"], defaultEffort: "low" },
		]);
		expect(thinkingOnly[0]?.defaultVariant.id).toBe("claude-opus-4-7-thinking-low");
		expect(findModelVariant(thinkingOnly, "claude-opus-4-7-thinking")?.variant.id).toBe("claude-opus-4-7-thinking-low");
	});

	it("starts a model on its bare id when the agent lists that beside the medium variant", () => {
		const families = collapseModelVariants([
			{ id: "foo", label: "Foo", efforts: ["medium", "high"] },
			{ id: "foo-fast", label: "Foo Fast", efforts: ["low", "high"], defaultEffort: "high" },
		]);
		expect(families[0]?.defaultVariant).toMatchObject({ id: "foo", source: "foo" });
		expect(families[0]?.defaultVariant.effort).toBeUndefined();
		expect(findModelVariant(families, "foo")?.variant.id).toBe("foo");
		expect(pickModelVariant(families[0]!, { effort: "medium" }).id).toBe("foo-medium");
		expect(pickModelVariant(families[0]!, { effort: "high" }).id).toBe("foo-high");
		expect(pickModelVariant(families[0]!, { fast: true }).id).toBe("foo-high-fast");
	});

	it("reads efforts as the daemon does", () => {
		expect(splitVariantEffort("gpt-5.5-extra-high-fast")).toEqual({ base: "gpt-5.5-fast", effort: "xhigh" });
		expect(splitVariantEffort("gpt-5.1-codex-max")).toEqual({ base: "gpt-5.1-codex-max" });
		expect(splitVariantEffort("qwen3-max")).toEqual({ base: "qwen3-max" });
		expect(modelEffortVariantId("gemini-4-neon", "high")).toBe("gemini-4-neon-high");
	});
});

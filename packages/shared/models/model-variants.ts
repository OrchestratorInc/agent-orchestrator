/**
 * Cursor lists one entry per model, effort, thinking and speed ("Claude Opus 4.7 1M High
 * Thinking Fast" and ~250 siblings), and Antigravity one per model and effort ("Claude
 * Opus 5.5 (High)"). Pickers show each model once with the settings as controls; the
 * variant id is still what is sent to the agent.
 */

export interface ModelVariant {
	/** What is sent to run this variant. */
	id: string;
	/** The catalog entry it comes from: the variant itself, or the model the daemon folded it into. */
	source: string;
	/** The variant at the effort its folded source lists as its default. */
	sourceDefault?: boolean;
	/** From a model the daemon folded, whose efforts are listed apart from its id. */
	folded?: boolean;
	/** Absent when the family has no effort levels. */
	effort?: string;
	thinking: boolean;
	fast: boolean;
}

export interface ModelFamily {
	/** The variant id with its setting suffixes removed. */
	id: string;
	label: string;
	group: string;
	variants: ModelVariant[];
	/** The variant the agent itself lists without qualifiers. */
	defaultVariant: ModelVariant;
	/** Effort levels this family offers, lowest first. */
	efforts: string[];
	hasFast: boolean;
	hasThinkingChoice: boolean;
}

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
/**
 * A setting word at the end of a label. The two-word ones come first so they are taken whole.
 * Antigravity puts its effort in parentheses: "Gemini 4 Neon (XHigh)".
 */
const LABEL_SUFFIX = / (\((?:xhigh|high|medium|low|minimal)\)|no thinking|extra high|thinking|fast|high|medium|low|max|none|minimal)$/i;
const VENDORS: Array<[RegExp, string]> = [
	[/^claude\b/i, "Anthropic"],
	[/^(gpt|codex|o\d)\b/i, "OpenAI"],
	[/^gemini\b/i, "Google"],
	// Antigravity's gemini-pro-orchestrator models.
	[/^orchestrator\b/i, "Google"],
	[/^grok\b/i, "xAI"],
	[/^(composer|auto)\b/i, "Cursor"],
	[/^glm\b/i, "Z.ai"],
	[/^kimi\b/i, "Moonshot"],
	[/^muse\b/i, "Meta"],
	[/^deepseek\b/i, "DeepSeek"],
	[/^qwen\b/i, "Alibaba"],
];

/** Agents whose catalogs fold settings into the model id. */
export function listsModelVariants(harness: string | undefined): boolean {
	return harness === "cursor" || harness === "agy";
}

/** The vendor a model belongs to, read from the start of its name. */
function modelVendor(label: string): string {
	const trimmed = label.trim();
	return VENDORS.find(([pattern]) => pattern.test(trimmed))?.[1] ?? trimmed.split(/\s+/)[0] ?? "";
}

/** Models grouped by vendor, each group where its first model was. */
export function groupModelsByVendor<T extends { label: string; group?: string }>(models: T[]): (T & { group: string })[] {
	const grouped = models.map((model) => ({ ...model, group: model.group || modelVendor(model.label) }));
	const order = [...new Set(grouped.map((model) => model.group))];
	return grouped.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
}

function parseVariantId(id: string): { base: string; effort?: string; thinking: boolean; fast: boolean } {
	const tokens = id.split("-");
	let effort: string | undefined;
	let thinking = false;
	let fast = false;
	while (tokens.length > 1) {
		const last = tokens[tokens.length - 1].toLowerCase();
		if (last === "fast" && !fast) {
			fast = true;
		} else if (last === "thinking" && !thinking) {
			thinking = true;
		} else if (effort === undefined && last === "high" && tokens[tokens.length - 2]?.toLowerCase() === "extra") {
			effort = "xhigh";
			tokens.pop();
		} else if (effort === undefined && EFFORT_ORDER.includes(last) &&
			// "codex-max" is a model of its own, not GPT Codex at Max effort.
			!(last === "max" && tokens[tokens.length - 2]?.toLowerCase() === "codex")) {
			effort = last;
		} else {
			break;
		}
		tokens.pop();
	}
	return { base: tokens.join("-"), effort, thinking, fast };
}

function cleanLabel(label: string): string {
	return label.replace(/[​-‍﻿]/g, "").replace(/\b1M\b/g, "").replace(/\s+/g, " ").trim();
}

function baseLabel(label: string): string {
	let text = cleanLabel(label);
	// "Codex Max" is a model of its own, not Codex at Max effort.
	while (LABEL_SUFFIX.test(text) && !/codex max$/i.test(text)) text = text.replace(LABEL_SUFFIX, "").trim();
	return text;
}

/**
 * The effort a variant id carries, with only that word removed: "claude-4.6-opus-high-thinking" is
 * "claude-4.6-opus-thinking" at high. The daemon reads ids the same way (backend/pkg/modelvariants).
 */
export function splitVariantEffort(id: string): { base: string; effort?: string } {
	const tokens = id.split("-");
	const seen = new Set<string>();
	for (let end = tokens.length; end > 1; end--) {
		const last = tokens[end - 1].toLowerCase();
		if ((last === "fast" || last === "thinking") && !seen.has(last)) {
			seen.add(last);
			continue;
		}
		if (last === "high" && end > 2 && tokens[end - 2].toLowerCase() === "extra") {
			return { base: [...tokens.slice(0, end - 2), ...tokens.slice(end)].join("-"), effort: "xhigh" };
		}
		const previous = tokens[end - 2].toLowerCase();
		const first = tokens[0].toLowerCase();
		if (!EFFORT_ORDER.includes(last) || (last === "max" && previous === "codex") || first.startsWith("qwen") || first.startsWith("mistral")) break;
		return { base: [...tokens.slice(0, end - 1), ...tokens.slice(end)].join("-"), effort: last };
	}
	return { base: id };
}

/** The catalog entry for an id: the model itself, or for agy and Cursor the folded model a per-effort id belongs to. */
export function listedCatalogModel<T extends { id: string; efforts?: string[] | null }>(harness: string | undefined, models: readonly T[], id: string): T | undefined {
	const exact = models.find((model) => model.id === id);
	if (exact || !listsModelVariants(harness)) return exact;
	const { base, effort } = splitVariantEffort(id);
	return effort ? models.find((model) => model.id === base && model.efforts?.includes(effort)) : undefined;
}

/** The id that runs a model the daemon folded at one of its efforts: the effort goes before a trailing "-fast". */
export function modelEffortVariantId(id: string, effort: string | undefined): string {
	if (!effort || splitVariantEffort(id).effort) return id;
	return id.endsWith("-fast") ? `${id.slice(0, -"-fast".length)}-${effort}-fast` : `${id}-${effort}`;
}

/** Whether two ids name the same variant: "gpt-5.5-extra-high" and "gpt-5.5-xhigh" do. */
export function sameModelVariant(a: string, b: string): boolean {
	return a === b || variantKey(a) === variantKey(b);
}

function variantKey(id: string): string {
	const { base, effort } = splitVariantEffort(id);
	return `${base}\u0000${effort ?? ""}`;
}

type CatalogModel = { id: string; label: string; efforts?: string[] | null; defaultEffort?: string | null };

/**
 * Folds a variant-per-setting catalog into one entry per model. Order is kept. A model the daemon
 * already folded (it lists its efforts) offers one variant per effort, named as the agent takes it.
 */
export function collapseModelVariants(models: CatalogModel[]): ModelFamily[] {
	const families = new Map<string, { labels: string[]; plain?: string; variants: ModelVariant[] }>();
	for (const model of models) {
		if (model.efforts && model.efforts.length > 0) {
			const parsed = parseVariantId(model.id);
			const family = families.get(parsed.base) ?? { labels: [], variants: [] };
			families.set(parsed.base, family);
			const label = baseLabel(model.label);
			family.labels.push(label);
			// Folded with "medium" but no default effort: the agent also lists the bare id, and that is the default.
			const bareDefault = !model.defaultEffort && model.efforts.includes("medium");
			const defaultEffort = bareDefault ? undefined
				: model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : model.efforts[0];
			if (cleanLabel(model.label) === label && !parsed.fast) family.plain ??= modelEffortVariantId(model.id, defaultEffort);
			if (bareDefault) family.variants.push({ id: model.id, source: model.id, sourceDefault: true, folded: true, thinking: parsed.thinking, fast: parsed.fast });
			for (const effort of model.efforts) {
				family.variants.push({
					id: modelEffortVariantId(model.id, effort), source: model.id, effort, folded: true, thinking: parsed.thinking, fast: parsed.fast,
					...(effort === defaultEffort ? { sourceDefault: true } : {}),
				});
			}
			continue;
		}
		const parsed = parseVariantId(model.id);
		const family = families.get(parsed.base) ?? { labels: [], variants: [] };
		families.set(parsed.base, family);
		const label = baseLabel(model.label);
		family.labels.push(label);
		// The entry the agent lists with no qualifier is the model's own default.
		if (cleanLabel(model.label) === label && !parsed.fast) family.plain ??= model.id;
		family.variants.push({ id: model.id, source: model.id, effort: parsed.effort, thinking: parsed.thinking, fast: parsed.fast });
	}
	return [...families.entries()].map(([id, family]) => {
		const explicit = new Set(family.variants.map((variant) => variant.effort).filter(Boolean));
		// A variant with no effort in its id sits at the level its siblings leave free.
		const implied = explicit.size > 0 && !explicit.has("medium") ? "medium" : undefined;
		const variants = family.variants.map((variant) => ({ ...variant, effort: variant.effort ?? implied }));
		const label = family.labels.reduce((shortest, next) => (next.length < shortest.length ? next : shortest));
		const efforts = EFFORT_ORDER.filter((effort) => variants.some((variant) => variant.effort === effort));
		const defaultVariant =
			variants.find((variant) => variant.id === family.plain) ??
			variants.find((variant) => !variant.fast && variant.sourceDefault) ??
			variants.find((variant) => variant.sourceDefault) ??
			variants.find((variant) => !variant.fast && variant.effort === "high") ??
			variants.find((variant) => !variant.fast && variant.effort === "medium") ??
			variants.find((variant) => !variant.fast) ??
			variants[0];
		return {
			id,
			label,
			group: modelVendor(label),
			variants,
			defaultVariant,
			efforts,
			hasFast: variants.some((variant) => variant.fast),
			hasThinkingChoice: variants.some((variant) => variant.thinking) && variants.some((variant) => !variant.thinking),
		};
	});
}

/**
 * The family and variant a variant id belongs to. An id the agent listed ("claude-4.6-opus-high-thinking")
 * finds the variant a folded catalog names "claude-4.6-opus-thinking-high", and a folded model's own id its default.
 * A folded model's id finds its own default even where its family is named apart ("claude-opus-4-7-thinking").
 */
export function findModelVariant(families: ModelFamily[], variantId: string | undefined) {
	if (!variantId) return undefined;
	for (const family of families) {
		const variant = family.variants.find((candidate) => candidate.id === variantId);
		if (variant) return { family, variant };
	}
	const key = variantKey(variantId);
	for (const family of families) {
		const variant = family.variants.find((candidate) => variantKey(candidate.id) === key);
		if (variant) return { family, variant };
	}
	for (const family of families) {
		const variant = family.variants.find((candidate) => candidate.source === variantId && candidate.sourceDefault);
		if (variant) return { family, variant };
	}
	const family = families.find((candidate) => candidate.id === variantId);
	return family ? { family, variant: family.defaultVariant } : undefined;
}

/** The family's variant closest to the wanted settings: effort over thinking over speed, as not every combination exists. */
export function pickModelVariant(
	family: ModelFamily,
	want: { effort?: string; thinking?: boolean; fast?: boolean },
): ModelVariant {
	const byEffort = family.variants.filter((variant) => want.effort === undefined || variant.effort === want.effort);
	const pool = byEffort.length > 0 ? byEffort : family.variants;
	const byThinking = pool.filter((variant) => want.thinking === undefined || variant.thinking === want.thinking);
	const narrowed = byThinking.length > 0 ? byThinking : pool;
	const bySpeed = narrowed.filter((variant) => variant.fast === Boolean(want.fast));
	// An effort the family lacks starts it at its default, not at whichever variant is listed first.
	const ownDefault = want.effort === undefined || byEffort.length === 0
		? bySpeed.find((variant) => variant.sourceDefault) ?? bySpeed.find((variant) => variant === family.defaultVariant) : undefined;
	return ownDefault ?? bySpeed[0] ?? narrowed[0] ?? family.defaultVariant;
}

const UPPERCASE_WORDS = new Set(["gpt", "glm", "ai", "api"]);
const GROUP_NAMES: Record<string, string> = { openai: "OpenAI", xai: "xAI", deepseek: "DeepSeek", "z.ai": "Z.ai", opencode: "OpenCode", zai: "Z.ai" };

/** A readable name for a model listed only by id ("gpt-5.3-codex-spark" is "GPT-5.3 Codex Spark"); written-out labels are kept. */
export function readableModelLabel(label: string): string {
	// A routed id ("openrouter/anthropic/claude-haiku-4.5") is named by its last part.
	label = label.slice(label.lastIndexOf("/") + 1);
	if (!label || /[A-Z\s]/.test(label)) return label;
	const words: string[] = [];
	for (const part of label.split("-")) {
		const previous = words[words.length - 1];
		if (/^\d/.test(part) && previous && UPPERCASE_WORDS.has(previous.toLowerCase())) {
			words[words.length - 1] = `${previous}-${part}`;
		} else {
			words.push(UPPERCASE_WORDS.has(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1));
		}
	}
	return words.join(" ");
}

/** A running agent's "<provider>/<model>" choice named as its catalog shows it, under its provider. */
export function providerQualifiedChoice<T extends { value: string; name: string; group?: string; groupName?: string }>(choice: T, harness: string): T {
	const slash = choice.value.indexOf("/");
	if (slash <= 0 || choice.group || choice.groupName) return choice;
	const provider = choice.value.slice(0, slash);
	const namedByProvider = choice.name.toLowerCase().startsWith(`${provider.toLowerCase()}/`);
	const isOpenCode = harness === "opencode" || harness === "opencode-v2";
	if (!namedByProvider && !isOpenCode) return choice;
	return {
		...choice,
		name: namedByProvider ? readableModelLabel(choice.name.slice(slash + 1)) : choice.name,
		// OpenCode's provider IDs are distinct routes, even its own opencode and
		// opencode-go. Suppressing either group lets same-name choices collapse.
		group: isOpenCode ? provider : modelGroupLabel(provider, harness),
		...(isOpenCode ? { groupName: readableProviderName(provider) } : {}),
	};
}

/**
 * The heading for models listed under a provider id: "openai-codex" becomes "OpenAI Codex".
 * An agent's own id yields none: Kimi's "managed:kimi-code" is not shown.
 */
export function modelGroupLabel(group: string | undefined, harness: string): string | undefined {
	const raw = (group ?? "").trim();
	if (!raw) return undefined;
	const id = raw.slice(raw.lastIndexOf(":") + 1).toLowerCase();
	if (!id || id.startsWith("[")) return undefined;
	const own = harness.toLowerCase().replace(/[^a-z0-9]/g, "");
	if (own && id.replace(/[^a-z0-9]/g, "").includes(own)) return undefined;
	return readableProviderName(raw);
}

// Provider display names are independent of whether a harness hides its own group.
function readableProviderName(raw: string): string {
	// Vendor names from a variant catalog are already written out.
	if (/[A-Z]/.test(raw)) return raw;
	const id = raw.slice(raw.lastIndexOf(":") + 1).toLowerCase();
	return id.split(/[-_\s]+/).map((word) => GROUP_NAMES[word] ?? word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

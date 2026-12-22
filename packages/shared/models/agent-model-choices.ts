import { CLAUDE_DESCRIBED_MODEL, isDefaultPlaceholderLabel } from "./cloud-model-label";
import { collapseModelVariants, listsModelVariants } from "./model-variants";

// Named as the mobile app names them: one copy, here.
export { cloudModelLabel, isDefaultPlaceholderLabel } from "./cloud-model-label";

export function isConcreteModelID(id: string): boolean {
	return id !== "" && id.toLowerCase() !== "default";
}

/**
 * Whether a local New Task may take a typed model ID. Mastra Code lists no
 * models and selects its native model by ID; other harnesses keep their catalog.
 */
export function acceptsLocalModelID(agentId: string, catalog?: { customModelEntry?: string }): boolean {
	return agentId === "mastra-code" && catalog?.customModelEntry === "direct";
}

/**
 * Leaves out the models switched off in Settings → Harness → Models. An empty
 * or unset list means every model, and models a catalog adds later are offered.
 * Ids in `keep` (a model a project, draft, or session already uses) stay listed
 * so a saved choice never vanishes. `modelID` maps an entry to its catalog id
 * when the list names models another way (Claude's chat aliases).
 * `narrowed` is true only when some catalog model was hidden.
 */
export function filterDisabledModels<T extends { id: string; unavailableReason?: string }>(
	models: T[],
	disabled: readonly string[] | undefined,
	keep: ReadonlyArray<string | undefined> = [],
	modelID: (model: T) => string = (model) => model.id,
): { models: T[]; narrowed: boolean } {
	if (!disabled?.length) return { models, narrowed: false };
	const kept = new Set(keep.filter((id): id is string => !!id));
	const hidden = new Set(disabled);
	const filtered = models.filter((model) => kept.has(model.id) || !hidden.has(modelID(model)));
	// A picker needs a model, so a list that switches off every one that can be picked offers the whole catalog.
	if (!filtered.some((model) => kept.has(model.id) || isModelSelectable(model)) || filtered.length === models.length) return { models, narrowed: false };
	return { models: filtered, narrowed: true };
}

/**
 * The catalog models a not-yet-running agent would offer: its credentialed providers' (as its
 * own session lists), minus those switched off in Settings. Offered whole if none match.
 */
export function offeredCatalogModels<T extends { id: string; provider?: string }>(
	catalog: { models: T[]; configuredProviders?: string[]; runnableModels?: string[] } | undefined,
	disabled: readonly string[] | undefined,
	keep: ReadonlyArray<string | undefined> = [],
): T[] {
	const models = catalog?.models ?? [];
	// An agent that names the models it can run (OpenCode) is taken at its word;
	// the rest of its catalog is every model it knows of, there to browse.
	const runnable = new Set([...(catalog?.runnableModels ?? []), ...keep.filter((id): id is string => Boolean(id))]);
	const configured = new Set(catalog?.configuredProviders ?? []);
	const usable = catalog?.runnableModels?.length
		? models.filter((model) => runnable.has(model.id))
		: configured.size > 0 ? models.filter((model) => !model.provider || configured.has(model.provider)) : models;
	return filterDisabledModels(usable.length > 0 ? usable : models, disabled, keep).models;
}

export function modelChoiceLabel(choice: { id: string; label: string }): string {
	return isDefaultPlaceholderLabel(choice.label) ? choice.id : choice.label || choice.id;
}

export function agentModelDisplayLabel(agentId: string | undefined, label: string): string {
	return agentId === "claude-code" ? label.replace(/^Claude\s+/i, "") : label;
}

const CLAUDE_FAMILIES = ["fable", "opus", "sonnet", "haiku"];

/**
 * The model a Cloud catalog marks as its default, among `offered` (named by cloudModelLabel).
 * A placeholder default ("Default (recommended)") stands for the model its description
 * names, which Claude lists as a family alias: "Opus 5.5" is `opus`.
 */
export function cloudDefaultModel<T extends { id: string; label: string }>(
	catalog: ReadonlyArray<{ id: string; description?: string; default: boolean }>,
	offered: T[],
): T | undefined {
	const marked = catalog.find((model) => model.default);
	if (!marked) return undefined;
	if (isConcreteModelID(marked.id)) return offered.find((model) => model.id === marked.id);
	const described = CLAUDE_DESCRIBED_MODEL.exec(marked.description ?? "");
	if (!described) return undefined;
	const name = `${described[1]} ${described[2]}${described[3] ? " (1m context)" : ""}`.toLowerCase();
	const named = offered.filter((model) => agentModelDisplayLabel("claude-code", model.label).toLowerCase() === name);
	return named.find((model) => CLAUDE_FAMILIES.includes(model.id.replace(/\[.*\]$/, "").toLowerCase())) ?? named[0];
}

function claudeFamilyVersion(model: { id: string; label: string }) {
	for (const text of [modelChoiceLabel(model), model.id]) {
		// "(1M context)" and "[1m]" are not versions.
		const lower = text.toLowerCase().replace(/\(.*?\)|\[.*?\]/g, "");
		const family = CLAUDE_FAMILIES.findIndex((name) => lower.includes(name));
		// Major and minor only: skips snapshot dates and suffixes like "v1:0".
		const version = lower.match(/\d+/g)?.filter((part) => part.length <= 2).slice(0, 2).map(Number);
		if (family >= 0 && version?.length) return { family, version };
	}
	return undefined;
}

function compareVersionsDesc(a: number[], b: number[]) {
	for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
		if ((a[i] ?? 0) !== (b[i] ?? 0)) return (b[i] ?? 0) - (a[i] ?? 0);
	}
	return 0;
}

/** The newest effort-capable concrete model for a Claude family alias, matching spawn validation. */
export function newestClaudeFamilyModel<T extends { id: string; label?: string; efforts?: string[] }>(models: T[], alias: string): T | undefined {
	const family = CLAUDE_FAMILIES.indexOf(alias.trim().replace(/\[1m\]$/, "").toLowerCase());
	if (family < 0) return undefined;
	let best: { model: T; version: number[] } | undefined;
	for (const model of models) {
		if (!model.efforts?.length) continue;
		const parsed = claudeFamilyVersion({ id: model.id, label: model.label ?? "" });
		if (parsed?.family === family && (!best || compareVersionsDesc(parsed.version, best.version) < 0)) {
			best = { model, version: parsed.version };
		}
	}
	return best?.model;
}

// A context variant ("opus[1m]", "Opus 5.5 (1M context)") is its own choice,
// not an older release of its family.
function claudeVariant(model: { id: string; label: string }): string {
	const variant = model.id.match(/\[(.*?)\]/)?.[1] ?? model.label.match(/\((.*?)\)/)?.[1] ?? "";
	return variant.toLowerCase().replace(/\s*context\s*$/, "").replace(/\s+/g, "");
}

/** The newest model of each Claude family (and context variant), in Fable, Opus, Sonnet, Haiku order, then everything else, newest first. Models without a family and version stay current. */
export function splitClaudeModels<T extends { id: string; label: string }>(models: T[]): { current: T[]; other: T[] } {
	const ranked = models.flatMap((model) => {
		const parsed = claudeFamilyVersion(model);
		return parsed ? [{ model, ...parsed }] : [];
	});
	ranked.sort((a, b) => a.family - b.family || compareVersionsDesc(a.version, b.version));
	const current: T[] = [];
	const other: T[] = [];
	const seen = new Set<string>();
	for (const { model, family } of ranked) {
		const slot = `${family}${claudeVariant(model)}`;
		(seen.has(slot) ? other : current).push(model);
		seen.add(slot);
	}
	current.push(...models.filter((model) => !claudeFamilyVersion(model)));
	return { current, other };
}

/**
 * One row per name within a group. Claude reaches one model by several ids (an alias
 * and its start id), which read the same once labeled. The row for `keep`, the chosen
 * model, stays, else one that can be chosen now; the others' ids become its aliases,
 * so a model remembered under any of them is still found.
 */
export function mergeSameNamedModels<T extends { id: string; label: string; group?: string; aliases?: string[] } & ModelAvailability>(models: T[], keep?: string): T[] {
	return models.flatMap((model) => {
		const twins = models.filter((other) => other.label === model.label && other.group === model.group);
		if (twins.length === 1) return [model];
		const kept = twins.find((other) => keep && (other.id === keep || other.aliases?.includes(keep)))
			?? twins.find(isModelSelectable) ?? twins[0];
		if (model !== kept) return [];
		const aliases = [...new Set(twins.flatMap((other) => [...(other === kept ? [] : [other.id]), ...(other.aliases ?? [])]))]
			.filter((id) => id !== kept.id);
		return [{ ...kept, aliases }];
	});
}

/**
 * Claude's chat model option offers family aliases ("opus", "sonnet[1m]") and bare ids.
 * Maps a choice to its catalog entry: an id to itself, an alias by the name Claude gives
 * it, since an alias can name an older model ("haiku" is Haiku 4.5), and with no name to
 * the newest model of its family and context variant.
 */
export function claudeChoiceModel<T extends { id: string; label: string }>(catalog: T[]): ((value: string, name?: string) => T | undefined) | undefined {
	if (catalog.length === 0) return undefined;
	const newest = splitClaudeModels(catalog).current;
	return (value: string, name?: string) => {
		const id = value.toLowerCase();
		const exact = catalog.find((model) => model.id.toLowerCase() === id);
		if (exact) return exact;
		const named = name?.trim().toLowerCase();
		if (named && /\d/.test(named)) {
			return catalog.find((model) => agentModelDisplayLabel("claude-code", model.label).toLowerCase() === named);
		}
		const family = id.replace(/\[.*?\]$/, "");
		const variant = claudeVariant({ id, label: "" });
		return newest.find((model) => claudeVariant(model) === variant
			&& (model.id.toLowerCase().includes(`-${family}-`)
				|| agentModelDisplayLabel("claude-code", model.label).toLowerCase().startsWith(family)));
	};
}

/** The daemon's own default for new sessions (NewSessionModelDefault), when nobody chose a model. */
type NewSessionDefault = { model: string; effort?: string };

/**
 * A catalog's models with AO's own default marked, for pickers that start a new session.
 * Pickers of a running session, or of a reviewer, read the catalog as is: those start on the agent's default.
 * `named` is a model already saved by name: it runs at its own effort, not at the default's.
 */
export function withNewSessionDefault<T extends { id: string; isDefault?: boolean; defaultEffort?: string }>(
	catalog: { models?: T[]; newSessionDefault?: NewSessionDefault } | undefined,
	named?: string,
): T[] | undefined {
	const own = catalog?.newSessionDefault;
	if (!catalog?.models || !own) return catalog?.models;
	return catalog.models.map((model) => model.id === own.model
		? { ...model, isDefault: true, defaultEffort: (model.id !== named && own.effort) || model.defaultEffort }
		: model.isDefault ? { ...model, isDefault: false } : model);
}

/**
 * A local catalog as the pickers of a new session show it: the default row is the model the daemon
 * starts on when none is sent, the person's Settings default it can run, else AO's own (withDefaultModel).
 */
export function newSessionCatalog<T extends { models?: { id: string; isDefault?: boolean; defaultEffort?: string; unavailableReason?: string }[]; newSessionDefault?: NewSessionDefault }>(
	catalog: T, saved?: { model?: string; effort?: string }, named?: string,
): T {
	const listed = catalog.models?.find((model) => model.id === saved?.model && !model.unavailableReason);
	const newSessionDefault = listed ? { model: listed.id, effort: saved?.effort || undefined }
		: catalog.newSessionDefault && { ...catalog.newSessionDefault, effort: (!saved?.model && saved?.effort) || catalog.newSessionDefault.effort };
	return newSessionDefault ? { ...catalog, newSessionDefault, models: withNewSessionDefault({ models: catalog.models, newSessionDefault }, named) } : catalog;
}

/** The model an agent runs when told none: the one its catalog marks, else the newest Sonnet for Claude Code, which marks none. */
export function agentDefaultModel<T extends { id: string; label: string; isDefault?: boolean }>(agentId: string, models: T[] | undefined): T | undefined {
	return models?.find((model) => model.isDefault && isConcreteModelID(model.id)) ??
		(agentId === "claude-code" ? splitClaudeModels(models ?? []).current.find((model) => /sonnet/i.test(modelChoiceLabel(model))) : undefined);
}

type ModelAvailability = { requiresVersion?: string; unavailableReason?: string };

/** Whether a model can be chosen now. The daemon marks models the installed agent CLI is too old to run. */
export function isModelSelectable(model: ModelAvailability): boolean {
	return !model.unavailableReason;
}

/**
 * Drops the daemon's availability marks, which describe this computer's agent CLI,
 * for models that run elsewhere (a cloud worker brings its own CLI).
 */
export function withoutLocalAvailability<T extends ModelAvailability>(models: T[]): T[] {
	if (!models.some((model) => model.requiresVersion || model.unavailableReason)) return models;
	return models.map((model) => (model.requiresVersion || model.unavailableReason
		? { ...model, requiresVersion: undefined, unavailableReason: undefined }
		: model));
}

/**
 * A configured family alias ("sonnet") duplicates that family's newest model, so mark that model as the default instead.
 * When this computer's CLI cannot run that newest model the alias stays the default: each CLI resolves it to a model
 * it can run, and a cloud worker with a newer CLI still gets the newest one. Folding into an older model would pin that.
 */
export function foldClaudeAliasDefault<T extends { id: string; label: string; isDefault?: boolean } & ModelAvailability>(models: T[]): T[] {
	const alias = models.find((model) => model.isDefault && CLAUDE_FAMILIES.includes(model.id));
	if (!alias) return models;
	const rest = models.filter((model) => model !== alias);
	const family = CLAUDE_FAMILIES.indexOf(alias.id);
	const newest = splitClaudeModels(rest).current.find((model) => claudeFamilyVersion(model)?.family === family && claudeVariant(model) === "");
	return newest && isModelSelectable(newest) ? rest.map((model) => (model === newest ? { ...model, isDefault: true } : model)) : models;
}

/** A recorded model id by its name in the agent's list, however that agent's chat spells the id. */
export function recordedModelName(harness: string, model: string, models: Array<{ id: string; label: string }>): string {
	const id = model.replace(/\[.*$/, "");
	const label = models.find((entry) => entry.id === id)?.label
		// Cursor's chat names a model once; its list has an entry per setting.
		?? (listsModelVariants(harness) ? collapseModelVariants(models).find((family) => family.id === id)?.label : undefined)
		// Claude Code's "opus" is the newest model of that family.
		?? (harness === "claude-code" ? splitClaudeModels(models).current.find((entry) => entry.id.includes(`-${id}-`))?.label : undefined);
	return agentModelDisplayLabel(harness, label ?? id);
}

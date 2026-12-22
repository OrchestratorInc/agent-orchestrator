import { findModelVariant, listsModelVariants, pickModelVariant } from "../../shared/models/model-variants";
import { splitModelChoices, type TurnSettingChoice } from "./chat/turnSettingsModel";
import { withNewSessionDefault } from "../../shared/models/agent-model-choices";
import type { AgentModelCatalog, AgentModelInfo, AOSettings } from "./api";
import { modelFamilies } from "./modelAvailability";

export type SpawnModelDefaults = {
	selectedAgent: string;
	projectWorkerAgent?: string;
	projectWorkerModel?: string;
};

export type SpawnModelSource = { projectId: string | null; agentId: string };

export type SpawnAgentDefaults = {
	projectWorkerAgent?: string;
	projectAgent?: string;
	availableAgents: readonly string[];
};

export function resolveSpawnAgent(input: SpawnAgentDefaults): string {
	for (const candidate of [input.projectWorkerAgent, input.projectAgent]) {
		if (candidate && input.availableAgents.includes(candidate)) return candidate;
	}
	return input.availableAgents[0] ?? "";
}

export function spawnModelSourceChanged(current: SpawnModelSource, next: SpawnModelSource): boolean {
	return current.projectId !== next.projectId || current.agentId !== next.agentId;
}

/**
 * The model the project pins for the agent about to be spawned, or "" for none.
 *
 * Only the project's own configuration counts here; the catalog's default is
 * what the default row names, and modelOverride sends it.
 */
export function resolveSpawnModel(input: SpawnModelDefaults): string {
	if (input.selectedAgent !== input.projectWorkerAgent) return "";
	return (input.projectWorkerModel ?? "").trim();
}

export function availableSpawnModel(value: string, models: readonly AgentModelInfo[]): string {
	const id = value.trim();
	return id && models.find((model) => model.id === id)?.unavailableReason ? "" : value;
}

/**
 * What to send as the model: the one New task shows, as the desktop's New task
 * sends it (TaskComposer's requestedModel).
 *
 * A picked value is sent even when the project pins the same one. The old rule
 * dropped it as redundant, so choosing the model the sheet had *shown* as the
 * default sent no model at all: the session recorded nothing, and the chat had no
 * way to know what was asked for, so it displayed whatever the thread happened to
 * be running.
 *
 * With nothing picked, the project's pin (`value` while untouched) is left to the
 * server, which applies it. Else the default row's model (`catalogDefault`, the
 * catalog's default: "Opus 5.5 · Default") is sent. That row is the only way the
 * menu offers it, and sending nothing let the agent start on its own default:
 * Claude Code's depends on the account (Sonnet on some), and Codex's list named
 * Astra while a fresh thread came up on Sol, so the chat named another model than
 * New task had. Nothing is sent only when the catalog names no concrete default.
 */
export function modelOverride(value: string, touched: boolean, catalogDefault?: string): string | undefined {
	const clean = value.trim();
	if (touched && clean && clean !== "__auto__") return clean;
	if (!touched && clean && clean !== "__auto__") return undefined;
	const fallback = catalogDefault?.trim() ?? "";
	return fallback && fallback.toLowerCase() !== "default" ? fallback : undefined;
}

/**
 * Whether Fast mode stays on when the new task's model changes to `next`:
 * only for a model that also has a faster tier, as desktop's New chat keeps
 * it, so it is never on unseen for a model that cannot start in it, or one
 * `learned` says a chat here offered it for. The default row ("__auto__") runs
 * the project's pin (`projectPin`), else the catalog's default.
 */
export function spawnKeepsFast(models: readonly AgentModelInfo[], next: string, projectPin?: string, learned?: (model: AgentModelInfo) => boolean): boolean {
	const id = next === "__auto__" ? projectPin?.trim() : next;
	const model = id ? models.find((item) => item.id === id) : models.find((item) => item.isDefault);
	return Boolean(model && (model.supportsFast || learned?.(model)));
}

/**
 * The default row's model for modelOverride to send: the catalog's default, from
 * the selected agent's own loaded catalog. None for a list of modes, or when the
 * project pins a model or mode for the agent (`projectPin`): the server applies
 * the pin, and a mode list's default sent as the model would replace a pinned
 * mode (an Amp project pinned to "high" ran "medium"). As the desktop's New task
 * decides it (TaskComposer: !catalogUsesModes && !projectModelOrMode).
 */
export function defaultRowModelToSend(input: { catalog: Pick<AgentModelCatalog, "selectionMode" | "models" | "newSessionDefault"> | undefined; projectPin?: string; pinKnown?: boolean }): string | undefined {
	// `pinKnown` false: the project's details have not loaded (or failed to), so
	// its pin is unknown. A paired machine's catalog is the machine's, and its
	// default would override a pin it never reflects.
	if (input.pinKnown === false || !input.catalog || input.catalog.selectionMode === "mode" || input.projectPin?.trim()) return undefined;
	// The machine applies its own default, and falls back if the agent refuses it.
	if (input.catalog.newSessionDefault) return undefined;
	return input.catalog.models.find((model) => model.isDefault)?.id;
}

type SavedModelDefault = { defaultModel?: string; defaultEffort?: string };

/** The Settings default for an agent on a paired machine: the no-project one first, each field on its own, as the machine reads it. */
export function savedModelDefault(settings: Pick<AOSettings, "harnessDefaults" | "standaloneDefault"> | undefined, agent: string, standalone: boolean): SavedModelDefault {
	const saved = settings?.harnessDefaults?.[agent];
	const own = standalone && settings?.standaloneDefault?.agent === agent ? settings.standaloneDefault : undefined;
	return { defaultModel: own?.model || saved?.defaultModel, defaultEffort: own?.effort || saved?.defaultEffort };
}

/**
 * A paired machine's catalog as New task shows it: the default row is the model the machine starts a
 * session on when none is sent, the Settings default it can run, else AO's own (withDefaultModel).
 */
export function newTaskCatalog<T extends Pick<AgentModelCatalog, "models" | "newSessionDefault">>(catalog: T, saved?: SavedModelDefault): T {
	const listed = catalog.models?.find((model) => model.id === saved?.defaultModel && !model.unavailableReason);
	const newSessionDefault = listed ? { model: listed.id, effort: saved?.defaultEffort || undefined }
		: catalog.newSessionDefault && { ...catalog.newSessionDefault, effort: saved?.defaultEffort || catalog.newSessionDefault.effort };
	return newSessionDefault ? { ...catalog, newSessionDefault, models: withNewSessionDefault({ ...catalog, newSessionDefault }) ?? [] } : catalog;
}

/** How many of a catalog's models an agent's menu lists before "All models". */
export const MENU_MODEL_LIMIT = 12;

/**
 * One agent's models as its menu offers them. A menu builds every row up front,
 * and some catalogs hold thousands (opencode's lists every provider's), so it
 * lists the first few and the whole catalog opens in a sheet. The picked model
 * is always among them, so the menu can show it checked.
 *
 * Named, ordered and grouped as the chat's menu lists them, so one model reads
 * the same on both pages: Claude's models without the maker's name ("Fable
 * 5.1", not "Claude Fable 5.1"), by family as Claude Code lists them and newest
 * first within one, where the catalog comes alphabetical; and in a long menu,
 * each family's older versions one level down (`older`), as chat does.
 */
export function menuModels(models: readonly AgentModelInfo[], selected: string, limit = MENU_MODEL_LIMIT, harness?: string): { models: { id: string; label: string; unavailableReason?: string }[]; older: { id: string; label: string; unavailableReason?: string }[]; total: number; defaultLabel?: string; defaultId?: string } {
	if (listsModelVariants(harness)) return familyMenuModels(models, selected, limit);
	const fallback = models.find((model) => model.isDefault);
	// The default row stands for the catalog's default, so no other row repeats
	// it: Claude Code's catalog lists the newest Opus by alias ("Opus 5.5") and by
	// id ("Claude Opus 5.5"). A pinned copy stays, so the menu can tick it.
	const listed = claudeByFamily(fallback
		? models.filter((model) => model.id === selected || !sameModelName(model.label, fallback.label))
		: models);
	const shown = listed.slice(0, limit);
	const picked = selected && !shown.some((model) => model.id === selected) ? models.find((model) => model.id === selected) : undefined;
	const named = [...shown, ...(picked ? [picked] : [])].map((model) => ({ id: model.id, label: menuModelName(model.label), ...(model.unavailableReason ? { unavailableReason: model.unavailableReason } : {}) }));
	// Split as chat's menu, which lists the default among its choices: the
	// default row is its family's newest, so that family's other versions are
	// older ones ("Opus 5" under the default "Opus 5.5"). It leads the split and
	// is left out of the rows, which the default row already stands for.
	const split = splitModelChoices([
		...(fallback ? [{ value: "__auto__", label: menuModelName(fallback.label), selected: false }] : []),
		...named.map((model) => ({ value: model.id, label: model.label, unavailableReason: model.unavailableReason, selected: model.id === selected })),
	]);
	const back = (choices: readonly TurnSettingChoice[]) => choices.filter((choice) => choice.value !== "__auto__").map((choice) => ({ id: choice.value, label: choice.label, ...(choice.unavailableReason ? { unavailableReason: choice.unavailableReason } : {}) }));
	return {
		models: back(split.latest),
		older: back(split.older),
		total: models.length,
		defaultLabel: fallback ? menuModelName(fallback.label) : undefined,
		defaultId: fallback?.id,
	};
}

// AGY and Cursor list a model once per effort: one row per model, by maker, as on desktop.
function familyMenuModels(models: readonly AgentModelInfo[], selected: string, limit: number): ReturnType<typeof menuModels> {
	const families = modelFamilies(models);
	const picked = findModelVariant(families, selected);
	const fallback = models.find((model) => model.isDefault);
	const fallbackFamily = fallback ? findModelVariant(families, fallback.id)?.family : undefined;
	const effort = picked?.variant.effort;
	const rows = families
		.filter((family) => family !== fallbackFamily || family === picked?.family)
		.map((family) => {
			const variant = family === picked?.family ? picked.variant
				: effort && family.efforts.includes(effort) ? pickModelVariant(family, { ...picked?.variant, effort })
				: family.defaultVariant;
			return { id: variant.id, label: menuModelName(family.label), ...(family.unavailableReason ? { unavailableReason: family.unavailableReason } : {}) };
		});
	const shown = rows.slice(0, limit);
	const pickedRow = picked && !shown.some((row) => row.id === picked.variant.id) ? rows.find((row) => row.id === picked.variant.id) : undefined;
	// Cursor's thinking and fast variants have no control here, so the full list stays a tap away.
	const allReachable = families.every((family) => !family.hasFast && !family.hasThinkingChoice);
	return {
		models: pickedRow ? [...shown, pickedRow] : shown,
		older: [],
		total: allReachable ? rows.length : models.length,
		defaultLabel: fallbackFamily ? menuModelName(fallbackFamily.label) : undefined,
		defaultId: fallback?.id,
	};
}

export function variantEffortModel(harness: string, models: readonly AgentModelInfo[], modelId: string | undefined): AgentModelInfo | undefined {
	if (!listsModelVariants(harness) || !modelId) return undefined;
	const found = findModelVariant(modelFamilies(models), modelId);
	if (!found || models.find((model) => model.id === modelId)?.unavailableReason || found.family.efforts.length < 2) return undefined;
	return { id: modelId, label: found.family.label, efforts: found.family.efforts, defaultEffort: found.variant.effort };
}

export function modelVariantAtEffort(models: readonly AgentModelInfo[], modelId: string, effort: string): string | undefined {
	const found = findModelVariant(modelFamilies(models), modelId);
	return found && !models.find((model) => model.id === modelId)?.unavailableReason ? pickModelVariant(found.family, { ...found.variant, effort }).id : undefined;
}

export function spawnModelLabel(harness: string, models: readonly AgentModelInfo[], modelId: string): string {
	const family = listsModelVariants(harness) ? findModelVariant(modelFamilies(models), modelId)?.family : undefined;
	return menuModelName(family?.label ?? models.find((model) => model.id === modelId)?.label ?? modelId);
}

/** How many of an agent's models its menu lists, older ones included: past that, "All models" opens the rest. */
export function listedModels(menu: { models: readonly unknown[]; older?: readonly unknown[] } | undefined): number {
	return (menu?.models.length ?? 0) + (menu?.older?.length ?? 0);
}

/** A model's name as the chat's menu shows it: "Claude Opus 5.5" reads "Opus 5.5". */
export function menuModelName(label: string): string {
	return label.trim().replace(new RegExp(`^claude\\s+(?=(${CLAUDE_FAMILIES.join("|")})\\b)`, "i"), "");
}

/**
 * Claude's models as Claude Code's own picker, and so the chat's menu, lists
 * them: by family (Fable, Opus, Sonnet, Haiku), newest first within one. A
 * model with no Claude version (any other provider's) keeps its catalog place
 * after them, so other catalogs are left as they come.
 */
function claudeByFamily(models: readonly AgentModelInfo[]): AgentModelInfo[] {
	const ranked = models.map((model, index) => ({ model, index, ...claudeRank(model) }));
	return ranked
		.sort((a, b) => {
			if (a.version && b.version) return a.family - b.family || compareVersions(b.version, a.version) || a.index - b.index;
			if (a.version || b.version) return a.version ? -1 : 1;
			return a.index - b.index;
		})
		.map((entry) => entry.model);
}

function claudeRank(model: AgentModelInfo): { family: number; version?: number[] } {
	const text = `${model.label} ${model.id}`.toLowerCase();
	const family = CLAUDE_FAMILIES.findIndex((name) => text.includes(name));
	return family < 0 ? { family } : { family, version: claudeFamilyVersion(model, CLAUDE_FAMILIES[family]) };
}

/** "Opus 5.5" and "Claude Opus 5.5": one model, with and without its maker's name. */
function sameModelName(a: string, b: string): boolean {
	const bare = (label: string) => label.trim().toLowerCase().replace(/^claude\s+/, "");
	return bare(a) === bare(b);
}

/**
 * An agent's default-model row: the catalog's default by name, tagged as the
 * default, as chat's is. Choosing it follows the agent rather than pinning the
 * model, which is listed only here.
 */
export function defaultModelChoice(defaultLabel?: string): string {
	return defaultLabel ? `${defaultLabel} · Default` : "Default model";
}

/**
 * The model whose effort levels the composer offers while the task runs the
 * default model and the catalog marks none (Claude Code's never does): the
 * model desktop's New task would open on, Claude Code's newest Opus, else the
 * first that takes effort. Picking a level pins this model, since the server
 * cannot check a level against a model it cannot name.
 */
export function defaultEffortModel(harness: string, models: readonly AgentModelInfo[]): AgentModelInfo | undefined {
	const tunable = models.filter((model) => !model.unavailableReason && model.efforts?.length);
	return (harness === "claude-code" ? tunable.find((model) => /opus/i.test(model.label || model.id)) : undefined) ?? tunable[0];
}

const CLAUDE_FAMILIES = ["fable", "opus", "sonnet", "haiku"];

/**
 * The model a Claude family alias ("opus", "haiku[1m]") stands for: the
 * family's newest model, as the CLI resolves it, among those `accepts` keeps.
 * The catalog comes alphabetical, so a family's oldest model is listed first.
 * Undefined for a value that is no family alias.
 */
export function newestClaudeFamilyModel<T extends { id: string; label: string }>(models: readonly T[], alias: string, accepts: (model: T) => boolean = () => true): T | undefined {
	const family = alias.trim().toLowerCase().replace(/\[1m\]$/, "");
	if (!CLAUDE_FAMILIES.includes(family)) return undefined;
	let best: T | undefined;
	let bestVersion: number[] = [];
	for (const model of models) {
		// The alias's own row ("opus", labeled "Opus 5.5") is not a model of its own.
		if (CLAUDE_FAMILIES.includes(model.id.toLowerCase().replace(/\[.*\]$/, "")) || !accepts(model)) continue;
		const version = claudeFamilyVersion(model, family);
		if (version && (!best || compareVersions(version, bestVersion) > 0)) [best, bestVersion] = [model, version];
	}
	return best;
}

/**
 * The model a Claude family alias runs, for its effort levels: the family's
 * newest model that takes effort. The alias carries no levels of its own; the
 * server checks a level against that model (session_manager's
 * newestClaudeFamilyModel).
 */
export function claudeAliasModel(models: readonly AgentModelInfo[], alias: string): AgentModelInfo | undefined {
	return newestClaudeFamilyModel(models, alias, (model) => Boolean(model.efforts?.length));
}

// major.minor from a model's label or id, or undefined outside the family.
// Snapshot dates run past two digits and are ignored.
function claudeFamilyVersion(model: { id: string; label: string }, family: string): number[] | undefined {
	for (const text of [model.label, model.id]) {
		const lower = text.toLowerCase().replace(/\(.*?\)|\[.*?\]/g, "");
		if (!lower.includes(family)) continue;
		const version = (lower.match(/\d+/g) ?? []).filter((part) => part.length <= 2).slice(0, 2).map(Number);
		if (version.length) return version;
	}
	return undefined;
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const diff = (a[i] ?? 0) - (b[i] ?? 0);
		if (diff) return diff;
	}
	return 0;
}

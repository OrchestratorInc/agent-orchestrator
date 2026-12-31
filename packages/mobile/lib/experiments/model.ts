import type { ExperimentDefinition, ExperimentPlatform } from "./registry";

// What the person chose on Settings › Experimental, and which experiments that
// turns on. Pure, so store.ts holds no rules of its own.
//
// An experiment runs only while the master switch is on, its own switch is on,
// and this phone can run it. Turning the master switch off keeps every choice,
// so turning it back on brings them back.

export type ExperimentsState = {
	/** The master switch. */
	readonly enabled: boolean;
	/** Each experiment's own switch, by id. Absent is off. */
	readonly chosen: Readonly<Record<string, boolean>>;
};

export const INITIAL_EXPERIMENTS: ExperimentsState = { enabled: false, chosen: {} };

export type ExperimentEnvironment = {
	readonly platform: ExperimentPlatform;
	readonly dev: boolean;
	hasNativeModule(name: string): boolean;
};

/** The experiments this phone lists and can run, in the registry's order. */
export function availableExperiments(experiments: readonly ExperimentDefinition[], environment: ExperimentEnvironment): ExperimentDefinition[] {
	return experiments.filter((experiment) =>
		(!experiment.platforms || experiment.platforms.includes(environment.platform))
		&& (!experiment.devOnly || environment.dev)
		&& (!experiment.nativeModule || environment.hasNativeModule(experiment.nativeModule)));
}

export function withMasterSwitch(state: ExperimentsState, enabled: boolean): ExperimentsState {
	return { ...state, enabled };
}

export function withExperiment(state: ExperimentsState, id: string, on: boolean): ExperimentsState {
	return { ...state, chosen: { ...state.chosen, [id]: on } };
}

export function isExperimentOn(state: ExperimentsState, id: string, available: readonly ExperimentDefinition[]): boolean {
	return state.enabled && state.chosen[id] === true && available.some((experiment) => experiment.id === id);
}

/** The ids of the experiments running now, in the registry's order. */
export function activeExperimentIds(state: ExperimentsState, available: readonly ExperimentDefinition[]): string[] {
	return available.filter((experiment) => isExperimentOn(state, experiment.id, available)).map((experiment) => experiment.id);
}

export function serializeExperimentsState(state: ExperimentsState): string {
	return JSON.stringify(state);
}

/**
 * Reads what was saved. Anything unreadable is the initial, all-off state; a
 * choice for an experiment no longer in the registry, or one that is not a
 * boolean, is dropped.
 */
export function parseExperimentsState(raw: string | null, knownIds: readonly string[]): ExperimentsState {
	if (!raw) return INITIAL_EXPERIMENTS;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return INITIAL_EXPERIMENTS;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return INITIAL_EXPERIMENTS;
	const { enabled, chosen } = parsed as { enabled?: unknown; chosen?: unknown };
	if (typeof enabled !== "boolean") return INITIAL_EXPERIMENTS;
	const kept: Record<string, boolean> = {};
	if (chosen && typeof chosen === "object" && !Array.isArray(chosen)) {
		for (const [id, on] of Object.entries(chosen as Record<string, unknown>)) {
			if (knownIds.includes(id) && typeof on === "boolean") kept[id] = on;
		}
	}
	return { enabled, chosen: kept };
}

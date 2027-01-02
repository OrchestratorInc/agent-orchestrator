import { useEffect, useRef } from "react";

const KNOWN_LEVEL_ORDER = ["none", "off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Codex's level that works on one message for hours. A Cloud session runs it only when a person picks it there. */
export const PERSISTENT_EFFORT = "persistent";

export function withoutPersistentEffort<T extends { efforts?: string[] }>(models: readonly T[]): T[] {
	return models.map((model) => model.efforts?.includes(PERSISTENT_EFFORT)
		? { ...model, efforts: model.efforts.filter((effort) => effort !== PERSISTENT_EFFORT) }
		: model);
}

/**
 * The concrete level AO selects when a model reports effort levels but no
 * usable default for them. It is the middle level, so the picker never shows an
 * unselected state and the run uses exactly the level the picker shows.
 *
 * Returns undefined when the provider's default is one of the levels, so the
 * provider stays the source of truth whenever it names one.
 */
export function fallbackEffort(levels: string[], providerDefault?: string): string | undefined {
	const concrete = levels.filter((level) => level && level.toLowerCase() !== "default");
	if (concrete.length === 0) return undefined;
	if (providerDefault && concrete.includes(providerDefault)) return undefined;
	const ordered = concrete.every((level) => KNOWN_LEVEL_ORDER.includes(level))
		? [...concrete].sort((a, b) => KNOWN_LEVEL_ORDER.indexOf(a) - KNOWN_LEVEL_ORDER.indexOf(b))
		: concrete;
	return ordered[Math.floor((ordered.length - 1) / 2)];
}

/**
 * Applies AO's fallback effort so a level the picker shows as selected is also
 * the one in effect.
 *
 * It runs once each time a context (for example a model) is chosen, so a level
 * the user later changes or clears is not overwritten while it stays. By
 * default it does not touch whatever was already open when the picker mounted,
 * only what follows a change of context such as the user choosing another
 * model. `applyOnMount` opts a fresh surface in to being set immediately.
 */
export function useApplyEffortDefault(
	context: string,
	value: string | undefined,
	apply: (value: string) => void,
	{ disabled, applyOnMount }: { disabled?: boolean; applyOnMount?: boolean } = {},
) {
	const initialContext = useRef<string | undefined>(undefined);
	const lastContext = useRef<string | undefined>(undefined);
	const contextChanged = useRef(false);
	const applied = useRef<string | undefined>(undefined);
	const applyRef = useRef(apply);
	applyRef.current = apply;
	useEffect(() => {
		if (disabled) return;
		if (initialContext.current === undefined) initialContext.current = context;
		else if (context !== initialContext.current) contextChanged.current = true;
		if (context !== lastContext.current) applied.current = undefined;
		lastContext.current = context;
		if (!value) {
			// "Use agent model" clears the context; a later pick of the same model
			// must apply its fallback again. Keep the key when only effort is cleared.
			if (!context) applied.current = undefined;
			return;
		}
		if (!applyOnMount && !contextChanged.current) return;
		const key = JSON.stringify([context, value]);
		if (applied.current === key) return;
		applied.current = key;
		applyRef.current(value);
	}, [context, value, disabled, applyOnMount]);
}

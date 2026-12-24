import type { Settings } from "../hooks/useSettings";

/**
 * The model and effort Settings says a new session on `agent` starts with when the composer
 * names none. A project role's model still wins; callers check it first.
 */
export function settingsDefaultModel(settings: Pick<Settings, "harnessDefaults"> | undefined, agent: string): { model: string; effort: string } {
	const saved = settings?.harnessDefaults?.[agent];
	return { model: saved?.defaultModel ?? "", effort: saved?.defaultEffort ?? "" };
}

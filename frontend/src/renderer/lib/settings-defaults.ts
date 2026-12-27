import type { Settings } from "../hooks/useSettings";

/**
 * The model and effort Settings says a new session on `agent` starts with when the composer
 * names none: for a session without a project, what the standalone default for this agent names,
 * each field falling back to the agent's own default. A project role's model still
 * wins over both; callers check it first.
 */
export function settingsDefaultModel(settings: Pick<Settings, "harnessDefaults" | "standaloneDefault"> | undefined, agent: string, standalone: boolean): { model: string; effort: string } {
	if (!settings || !agent) return { model: "", effort: "" };
	const saved = settings.harnessDefaults?.[agent];
	const own = standalone && settings.standaloneDefault?.agent === agent ? settings.standaloneDefault : undefined;
	// Each field falls through on its own, as the daemon resolves it.
	return { model: own?.model || saved?.defaultModel || "", effort: own?.effort || saved?.defaultEffort || "" };
}

/**
 * The agent a session without a project starts on: the Settings default when it can run here,
 * else the last agent used when it can, else the ranked fallback. A pick in the composer is
 * applied by the caller before this.
 */
export function pickStandaloneAgent({ settingsAgent, lastAgent, available, fallback }: {
	settingsAgent?: string;
	lastAgent?: string;
	available: (agent: string) => boolean;
	fallback: string;
}): string {
	if (settingsAgent && available(settingsAgent)) return settingsAgent;
	if (lastAgent && available(lastAgent)) return lastAgent;
	return fallback;
}

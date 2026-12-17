import type { Settings } from "../hooks/useSettings";

/**
 * The model and effort Settings says a new session on `agent` starts with when the composer
 * names none: for a session without a project, the standalone default when it is for this
 * agent and names a model or effort; else the agent's own default. A project role's model still
 * wins over both; callers check it first.
 */
export function settingsDefaultModel(settings: Pick<Settings, "harnessDefaults" | "standaloneDefault"> | undefined, agent: string, standalone: boolean): { model: string; effort: string } {
	if (!settings || !agent) return { model: "", effort: "" };
	const own = settings.standaloneDefault;
	if (standalone && own?.agent === agent && (own.model || own.effort)) return { model: own.model ?? "", effort: own.effort ?? "" };
	const saved = settings.harnessDefaults?.[agent];
	return { model: saved?.defaultModel ?? "", effort: saved?.defaultEffort ?? "" };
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

import type { AgentModelCatalog } from "../hooks/useAgentModelsQuery";

// Use only the public catalogue. No account, project or prompt data belongs in this request.
export async function withOpenRouterModels(base: AgentModelCatalog, enabled: boolean, signal?: AbortSignal): Promise<AgentModelCatalog> {
	if (!enabled || !Array.isArray(base.models)) return base;
	try {
		const timeout = AbortSignal.timeout(5000);
		const response = await fetch("https://openrouter.ai/api/v1/models", {
			credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (!response.ok) return base;
		const { data } = await response.json();
		if (!Array.isArray(data)) return base;
		const models = [...base.models];
		const seen = new Set(models.map(model => model.id));
		for (const entry of data) {
			const id = entry?.id;
			if (typeof id !== "string" || !/^~?[a-zA-Z0-9][a-zA-Z0-9._:+/-]{0,199}$/.test(id) || seen.has(id)) continue;
			seen.add(id);
			models.push({ id, label: id });
		}
		return { ...base, models };
	} catch (error) {
		if (signal?.aborted) throw error;
		// Offline: keep the daemon default and manual model entry available.
		return base;
	}
}

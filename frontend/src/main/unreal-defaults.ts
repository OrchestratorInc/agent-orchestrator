export function usesPublicOpenRouter(env: NodeJS.ProcessEnv): boolean {
	return env.UNREAL_HARNESS_LLM_PROVIDER?.trim() === "openrouter"
		&& !Object.entries(env).some(([key, value]) => key.toUpperCase() === "UNREAL_HARNESS_LLM_BASE_URL" && value?.trim());
}

// Local desktop only. Never redirect an existing model, custom endpoint or generic credential.
export function unrealDefaults(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	if (Object.keys(env).some(key => /^UNREAL_HARNESS_LLM_(PROVIDER|MODEL|BASE_URL|API_KEY)$/i.test(key))) return env;
	return {
		...env,
		UNREAL_HARNESS_LLM_PROVIDER: "openrouter",
		UNREAL_HARNESS_LLM_MODEL: "openrouter/auto",
	};
}

import { expect, it } from "vitest";
import { unrealDefaults, usesPublicOpenRouter } from "./unreal-defaults";

it("sets OpenRouter only in the local daemon launch environment", () => {
	const env = {};
	expect(unrealDefaults(env)).toEqual({ UNREAL_HARNESS_LLM_PROVIDER: "openrouter", UNREAL_HARNESS_LLM_MODEL: "openrouter/auto" });
	expect(env).toEqual({});
});
it("checks the provider and endpoint independently of the model ID", () => {
	const env = { UNREAL_HARNESS_LLM_PROVIDER: "openrouter", UNREAL_HARNESS_LLM_MODEL: "vendor/paid" };
	expect(usesPublicOpenRouter(env)).toBe(true);
	expect(usesPublicOpenRouter({ ...env, UNREAL_HARNESS_LLM_BASE_URL: "https://example.org" })).toBe(false);
	expect(usesPublicOpenRouter({ UNREAL_HARNESS_LLM_MODEL: "openrouter/auto" })).toBe(false);
});
it.each(["PROVIDER", "BASE_URL", "API_KEY", "MODEL"])("preserves existing %s", name => {
	const env = { ["UNREAL_HARNESS_LLM_" + name]: "explicit" };
	expect(unrealDefaults(env)).toBe(env);
});

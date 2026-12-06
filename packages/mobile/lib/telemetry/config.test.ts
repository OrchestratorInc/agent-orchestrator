import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

afterEach(() => vi.unstubAllEnvs());
it("has no source key or official stamp", async () => {
	vi.stubEnv("EXPO_PUBLIC_POSTHOG_KEY", "");
	vi.stubEnv("EXPO_PUBLIC_AO_OFFICIAL_BUILD", "");
	vi.resetModules();
	const config = await import("./config");
	expect(config.MOBILE_POSTHOG_KEY).toBe("");
	expect(config.MOBILE_OFFICIAL_BUILD).toBe(false);
});
it("marks only the store and TestFlight production profile official", () => {
	const config = JSON.parse(readFileSync(resolve("eas.json"), "utf8"));
	expect(config.build.production.environment).toBe("production");
	expect(config.build.production.env.EXPO_PUBLIC_AO_OFFICIAL_BUILD).toBe("true");
	for (const profile of ["development", "preview"]) {
		expect(config.build[profile].env.EXPO_PUBLIC_AO_OFFICIAL_BUILD).toBeUndefined();
		expect(config.build[profile].env.EXPO_PUBLIC_POSTHOG_KEY).toBeUndefined();
	}
});
it("refuses production without a key while allowing source config evaluation", () => {
	const script = `require(${JSON.stringify(resolve("app.config.js"))})({ config: {} })`;
	const run = (profile: string, key: string) => spawnSync(process.execPath, ["-e", script], {
		env: { ...process.env, EAS_BUILD_PROFILE: profile, EXPO_PUBLIC_POSTHOG_KEY: key, GOOGLE_SERVICES_JSON: "" },
	});
	expect(run("production", "").status).not.toBe(0);
	expect(run("production", "phc_test").status).toBe(0);
	expect(run("development", "").status).toBe(0);
});

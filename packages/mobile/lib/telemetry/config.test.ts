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
it("selects production environment for store and TestFlight builds", () => {
	const config = JSON.parse(readFileSync(resolve("eas.json"), "utf8"));
	expect(config.build.production.environment).toBe("production");
	expect(config.build.production.env.EXPO_PUBLIC_AO_OFFICIAL_BUILD).toBeUndefined();
	for (const profile of ["development", "preview"]) {
		expect(config.build[profile].env.EXPO_PUBLIC_AO_OFFICIAL_BUILD).toBeUndefined();
		expect(config.build[profile].env.EXPO_PUBLIC_POSTHOG_KEY).toBeUndefined();
	}
});
it.each(["native build", "OTA preflight"])("requires both inputs for a production %s", (target) => {
	const args = target === "native build"
		? ["-e", 'require("./app.config.js")({ config: {} })']
		: ["scripts/check-production-telemetry.cjs"];
	const run = (key: string, official: string) => spawnSync(process.execPath, args, {
		env: {
			...process.env,
			EAS_BUILD_PROFILE: target === "native build" ? "production" : "",
			EXPO_PUBLIC_POSTHOG_KEY: key,
			EXPO_PUBLIC_AO_OFFICIAL_BUILD: official,
			GOOGLE_SERVICES_JSON: "",
		},
	});
	expect(run("", "true").stderr.toString()).toContain("EXPO_PUBLIC_POSTHOG_KEY is required");
	expect(run("phc_test", "").stderr.toString()).toContain("EXPO_PUBLIC_AO_OFFICIAL_BUILD=true is required");
	expect(run("phc_test", "true").status).toBe(0);
});

it("allows preview config evaluation without release credentials", () => {
	const result = spawnSync(process.execPath, ["-e", 'require("./app.config.js")({ config: {} })'], {
		env: { ...process.env, EAS_BUILD_PROFILE: "preview", EXPO_PUBLIC_POSTHOG_KEY: "", EXPO_PUBLIC_AO_OFFICIAL_BUILD: "", GOOGLE_SERVICES_JSON: "" },
	});
	expect(result.status).toBe(0);
});

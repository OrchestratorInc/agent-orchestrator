import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { cloudEnvironment } from "../shared/cloud-environment";
import { cloudEnvironmentFor, DEFAULT_CLOUD_CONTROL_PLANE_URL } from "./cloud-environment";

describe("cloudEnvironmentFor", () => {
	it("is production for the built-in production base", () => {
		expect(cloudEnvironmentFor(DEFAULT_CLOUD_CONTROL_PLANE_URL)).toBe("production");
		expect(cloudEnvironmentFor(`${DEFAULT_CLOUD_CONTROL_PLANE_URL}/`)).toBe("production");
		expect(cloudEnvironmentFor(` ${DEFAULT_CLOUD_CONTROL_PLANE_URL.toUpperCase()} `)).toBe("production");
	});

	it("is other for any other configured base", () => {
		for (const url of [
			"https://cloud.example.test",
			"http://127.0.0.1:8080",
			`${DEFAULT_CLOUD_CONTROL_PLANE_URL}/v2`,
			DEFAULT_CLOUD_CONTROL_PLANE_URL.replace("https:", "http:"),
			"not a url",
		]) {
			expect(cloudEnvironmentFor(url), url).toBe("other");
		}
	});

	it("is none when no control plane is configured", () => {
		expect(cloudEnvironmentFor(null)).toBe("none");
		expect(cloudEnvironmentFor("")).toBe("none");
		expect(cloudEnvironmentFor("   ")).toBe("none");
	});

	it("names the base the daemon ships as its default", () => {
		// The daemon owns the default (backend/internal/config/config.go); this
		// copy only recognises it, so the two must not drift apart.
		const config = readFileSync(resolve(__dirname, "../../../backend/internal/config/config.go"), "utf8");
		const match = /defaultCloudControlPlaneURL\s*=\s*"([^"]+)"/.exec(config);
		expect(match?.[1]).toBe(DEFAULT_CLOUD_CONTROL_PLANE_URL);
	});
});

describe("cloudEnvironment", () => {
	it("passes on only the vocabulary", () => {
		for (const value of ["production", "other", "none"]) expect(cloudEnvironment(value)).toBe(value);
		for (const value of ["staging", "https://cloud.example.test", "", null, 1]) expect(cloudEnvironment(value)).toBeUndefined();
	});
});

// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_POSTHOG_PROJECT_KEY } from "../shared/posthog-config";
import { desktopPostHogEnabled } from "./posthog-policy";

describe("desktop PostHog export policy", () => {
	const missing = () => false;
	it("keeps source builds silent even when packaged with a release version", () => {
		expect(DEFAULT_POSTHOG_PROJECT_KEY).toBe("");
		expect(desktopPostHogEnabled({}, true, DEFAULT_POSTHOG_PROJECT_KEY, missing)).toBe(false);
		expect(desktopPostHogEnabled({}, false, "phc_test", missing)).toBe(false);
	});
	it("allows packaged desktop exporter tests with a supplied key outside CI and containers", () => {
		expect(desktopPostHogEnabled({}, true, "phc_test", missing)).toBe(true);
	});
	it("silences CI and containers but preserves deliberate export and opt-out", () => {
		expect(desktopPostHogEnabled({ CI: "true" }, true, "phc_release", missing)).toBe(false);
		expect(desktopPostHogEnabled({}, true, "phc_release", (file) => file === "/.dockerenv")).toBe(false);
		expect(desktopPostHogEnabled({ CI: "true", AO_TELEMETRY_REMOTE: "posthog" }, true, "phc_test", missing)).toBe(true);
		expect(desktopPostHogEnabled({ AO_TELEMETRY_RENDERER: "off", AO_TELEMETRY_REMOTE: "posthog" }, true, "phc_test", missing)).toBe(false);
	});
});

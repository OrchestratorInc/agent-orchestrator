import { describe, expect, it } from "vitest";
import { sanitizeRendererProperties } from "../../telemetry";
import { isNudgeEvent, NUDGE_EVENTS, sanitizeNudgeProperties } from "../telemetry-schema";

describe("nudge telemetry allowlist", () => {
	it("knows its three events", () => {
		expect(Object.values(NUDGE_EVENTS).every(isNudgeEvent)).toBe(true);
		expect(isNudgeEvent("ao.renderer.cloud_suggestion_shown")).toBe(false);
	});

	it("keeps only listed properties and values", () => {
		expect(sanitizeNudgeProperties(NUDGE_EVENTS.clicked, {
			nudge: "near_limit", surface: "chat", action: "upgrade", level: "urgent", scope: "window", plan: "starter",
			org_id: "secret", used_minutes: 330, text: "hello",
		})).toEqual({ nudge: "near_limit", surface: "chat", action: "upgrade", level: "urgent", scope: "window", plan: "starter" });
		expect(sanitizeNudgeProperties(NUDGE_EVENTS.shown, { nudge: "spam", surface: "anywhere", plan: "enterprise-custom" }))
			.toEqual({ plan: "other" });
	});

	it("is the allowlist telemetry.ts applies to them", async () => {
		await expect(sanitizeRendererProperties(NUDGE_EVENTS.dismissed, { nudge: "try_cloud", surface: "new_chat", dismiss: "never", path: "/Users/me" }))
			.resolves.toEqual({ nudge: "try_cloud", surface: "new_chat", dismiss: "never" });
	});
});

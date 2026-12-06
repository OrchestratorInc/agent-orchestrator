import { beforeEach, describe, expect, it } from "vitest";
import {
	CHAT_FIRST_ONBOARDING_PERCENT,
	assignOnboardingVariant,
	onboardingVariant,
	recordOnboardingExposure,
	resetOnboardingExperimentMemory,
} from "./onboarding-experiment";

describe("chat-first onboarding assignment", () => {
	it("is a 50/50 split today", () => {
		expect(CHAT_FIRST_ONBOARDING_PERCENT).toBe(50);
		expect(assignOnboardingVariant(49, false)).toEqual({ variant: "chat", assigned_by: "cohort" });
		expect(assignOnboardingVariant(50, false)).toEqual({ variant: "control", assigned_by: "cohort" });
	});

	it("sends every install to the chat at 100", () => {
		for (const cohort of [0, 49, 50, 99, undefined]) {
			expect(assignOnboardingVariant(cohort, false, 100)).toEqual({ variant: "chat", assigned_by: "cohort" });
		}
	});

	it("splits by cohort at 50: 0 to 49 chat, 50 to 99 control, unknown control", () => {
		expect(assignOnboardingVariant(0, false, 50).variant).toBe("chat");
		expect(assignOnboardingVariant(49, false, 50).variant).toBe("chat");
		expect(assignOnboardingVariant(50, false, 50).variant).toBe("control");
		expect(assignOnboardingVariant(99, false, 50).variant).toBe("control");
		expect(assignOnboardingVariant(undefined, false, 50).variant).toBe("control");
		expect(assignOnboardingVariant(3.5, false, 50).variant).toBe("control");
	});

	it("lets the kill switch send everyone to control", () => {
		expect(assignOnboardingVariant(10, true)).toEqual({ variant: "control", assigned_by: "kill_switch" });
	});
});

describe("stored exposure", () => {
	beforeEach(() => {
		window.localStorage.clear();
		resetOnboardingExperimentMemory();
	});

	it("records the exposure once and keeps the first variant", () => {
		expect(onboardingVariant()).toBeUndefined();
		expect(recordOnboardingExposure({ variant: "chat", assigned_by: "cohort" })).toEqual({ assignment: { variant: "chat", assigned_by: "cohort" }, first: true });
		resetOnboardingExperimentMemory();
		expect(recordOnboardingExposure({ variant: "control", assigned_by: "kill_switch" })).toEqual({ assignment: { variant: "chat", assigned_by: "cohort" }, first: false });
		expect(onboardingVariant()).toBe("chat");
	});

	it("ignores a tampered stored value", () => {
		window.localStorage.setItem("ao.onboardingExperiment", JSON.stringify({ variant: "x", assigned_by: "cohort" }));
		expect(onboardingVariant()).toBeUndefined();
	});
});

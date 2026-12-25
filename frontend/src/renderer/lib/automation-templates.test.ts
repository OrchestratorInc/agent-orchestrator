// @vitest-environment node
import { describe, expect, it } from "vitest";
import { AUTOMATION_TEMPLATES } from "./automation-templates";
import { buildRRuleFromSchedule, scheduleFieldsFromRRule } from "./automation-schedule";

describe("bundled automation starters", () => {
	it.each(AUTOMATION_TEMPLATES)("keeps $id editable and schedulable", (template) => {
		expect(buildRRuleFromSchedule(scheduleFieldsFromRRule(template.rrule))).toBe(template.rrule);
		expect(template.prompt).toContain("Read only:");
		expect(template.prompt).toContain("If GitHub access");
	});
});

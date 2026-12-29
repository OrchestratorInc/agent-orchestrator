import { describe, expect, it } from "vitest";
import { BOT_CHARACTERS, BOT_COLORS, RETIRED_BOT_COLORS } from "../../../shared/orchestrator/bot-look";
import { CHARACTER_NAMES, COLOR_NAMES, ORCHESTRATOR_OBJECTIVES, nextOrchestratorColor, objectiveTooLong, repoCandidates, startingIdentity, uniqueOrchestratorName } from "./objectives";
import { ORCHESTRATOR_NAMES } from "../../../shared/orchestrator/names";

describe("new orchestrator defaults", () => {
	it("names every character and colour, and gives each template a real look", () => {
		expect(Object.keys(CHARACTER_NAMES).sort()).toEqual([...BOT_CHARACTERS].sort());
		expect(Object.keys(COLOR_NAMES).sort()).toEqual([...BOT_COLORS, ...RETIRED_BOT_COLORS].sort());
		for (const objective of ORCHESTRATOR_OBJECTIVES) {
			expect(BOT_COLORS).toContain(objective.color);
			expect(BOT_CHARACTERS).toContain(objective.character);
		}
	});
	it("continues the daemon's colour order, skipping colours in use", () => {
		expect(nextOrchestratorColor([])).toBe("blue");
		expect(nextOrchestratorColor(["blue.drummer", "green"])).toBe("violet");
	});
	it("names a new one uniquely", () => {
		expect(uniqueOrchestratorName("PR Reviewer", ["pr reviewer", "PR Reviewer 2"])).toBe("PR Reviewer 3");
		expect(startingIdentity(ORCHESTRATOR_OBJECTIVES[0], [], [], ORCHESTRATOR_NAMES)).toEqual({ name: "PR Reviewer", color: "violet", character: "listener" });
		expect(startingIdentity(undefined, ["disco cello"], ["blue"], ORCHESTRATOR_NAMES)).toEqual({ name: "Velvet Viola", color: "green", character: "conductor" });
	});
	it("measures the objective cap in bytes", () => {
		expect(objectiveTooLong("x".repeat(16 * 1024))).toBe(false);
		expect(objectiveTooLong("é".repeat(9000))).toBe(true);
	});
});

describe("repoCandidates", () => {
	it("offers project folders first, then home git folders, each once", () => {
		expect(repoCandidates(
			[{ name: "app", path: "/u/dev/app" }, { name: "bot" }],
			[{ name: "app", path: "/u/dev/app/", gitRepo: true }, { name: "notes", path: "/u/notes", gitRepo: false }, { name: "site", path: "/u/site", gitRepo: true }],
		)).toEqual([{ name: "app", path: "/u/dev/app" }, { name: "site", path: "/u/site" }]);
	});
});

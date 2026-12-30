import { describe, expect, it } from "vitest";
import { approvalLabel, approvalOptions, approvalShortLabel, cloudSpawnApproval, resolveApprovalMode } from "./spawnApproval";

describe("spawn approval modes", () => {
	it("offers every mode in the desktop's order, with its labels", () => {
		expect(approvalOptions("claude-code")).toEqual([
			{ id: "default", label: "Use Claude permissions", shortLabel: "Ask" },
			{ id: "auto", label: "Auto", shortLabel: "Auto" },
			{ id: "accept-edits", label: "Accept edits", shortLabel: "Edits" },
			{ id: "bypass-permissions", label: "Bypass permissions", shortLabel: "Bypass" },
		]);
		expect(approvalShortLabel("bypass-permissions")).toBe("Bypass");
		expect(approvalLabel("default", "aider")).toBe("Use agent permissions");
	});

	it("leaves out the modes an agent cannot start in", () => {
		expect(approvalOptions("codex").map((option) => option.id)).toEqual(["auto", "accept-edits", "bypass-permissions"]);
		expect(approvalOptions("opencode").map((option) => option.id)).toEqual(["default", "auto", "bypass-permissions"]);
	});

	it("names the mode the worker will start in: the choice, the project's, then Auto", () => {
		expect(resolveApprovalMode({ harness: "claude-code", chosen: "accept-edits", projectMode: "default" })).toBe("accept-edits");
		expect(resolveApprovalMode({ harness: "claude-code", projectMode: "bypass-permissions" })).toBe("bypass-permissions");
		expect(resolveApprovalMode({ harness: "claude-code", projectMode: "" })).toBe("auto");
		expect(resolveApprovalMode({ harness: "claude-code", projectMode: "nonsense" })).toBe("auto");
	});

	it("falls back to Auto when the agent cannot start in the chosen or project mode", () => {
		expect(resolveApprovalMode({ harness: "codex", chosen: "default" })).toBe("auto");
		expect(resolveApprovalMode({ harness: "opencode", projectMode: "accept-edits" })).toBe("auto");
	});

	it("names what Cloud starts an unpicked task in, in the desktop's words", () => {
		const shown = (input: Parameters<typeof cloudSpawnApproval>[0]) => {
			const { mode, options } = cloudSpawnApproval(input);
			return options.find((option) => option.id === mode)?.label;
		};
		const known = { projectKnown: true };
		expect(["claude-code", "codex", "cursor", "opencode"].map((harness) => shown({ harness, ...known }))).toEqual(Array(4).fill("Bypass permissions"));
		expect(shown({ harness: "agy", ...known })).toBe("Auto-approve");
		expect(shown({ harness: "claude-code", ...known, project: { agent: "claude-code", permissions: "default" } })).toBe("Use agent permissions");
		expect(shown({ harness: "codex", ...known, project: { agent: "codex", permissions: "default" } })).toBe("Full access");
		expect(shown({ harness: "codex", ...known, project: { agent: "claude-code", permissions: "default" } })).toBe("Bypass permissions");
		expect(shown({ harness: "claude-code", ...known, chosen: "auto", project: { agent: "claude-code", permissions: "default" } })).toBe("Auto-approve");
		expect(shown({ harness: "claude-code", projectKnown: false })).toBeUndefined();
		expect(shown({ harness: "claude-code", projectKnown: false, chosen: "accept-edits" })).toBe("Accept edits");
	});
});

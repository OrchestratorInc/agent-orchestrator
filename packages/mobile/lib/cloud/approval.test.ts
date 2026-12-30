import { expect, it } from "vitest";
import { cloudDefaultApproval } from "./approval";

it.each([
	["claude-code", "trusted", undefined, undefined, "bypass-permissions"],
	["codex", "trusted", undefined, undefined, "bypass-permissions"],
	["agy", "trusted", undefined, undefined, "auto"],
	["claude-code", "standard", undefined, undefined, "accept-edits"],
	["codex", "standard", undefined, undefined, "auto"],
	["claude-code", "trusted", "default", undefined, "default"],
	["claude-code", "standard", "bypass-permissions", undefined, "accept-edits"],
	["codex", "standard", "default", undefined, "auto"],
	["claude-code", "trusted", undefined, ["default", "accept-edits"], "accept-edits"],
	["claude-code", "read-only", "auto", undefined, undefined],
	["claude-code", undefined, undefined, undefined, undefined],
] as const)("names what a %s chat trusted as %s with the project's %s runs in", (harness, mode, chosen, offered, expected) => {
	expect(cloudDefaultApproval(harness, mode, chosen, offered)).toBe(expected);
});

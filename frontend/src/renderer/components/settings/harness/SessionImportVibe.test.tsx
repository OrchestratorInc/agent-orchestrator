// @vitest-environment node
import { expect, it } from "vitest";
import { IMPORTABLE_AGENTS } from "../../../lib/session-import-agents";

it("offers Vibe terminal histories for import", () => {
	expect(IMPORTABLE_AGENTS.has("vibe")).toBe(true);
});

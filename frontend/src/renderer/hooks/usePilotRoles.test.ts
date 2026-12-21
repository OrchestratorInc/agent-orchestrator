import { expect, it } from "vitest";
import { buildPilotRoleMap, pilotRole, pilotRoleLabel } from "./usePilotRoles";

const roles = buildPilotRoleMap({
	actor: "principal",
	requests: [],
	agents: [
		{ id: "codex-1", tier: "planner", role: "planner", provider: "codex", host: "pc", session: "a", revision: 3 },
		{ id: "codex-2", tier: "worker", role: "worker", provider: "codex", host: "the-closet", session: null, revision: 1 },
	],
	presets: [
		{ host: "pc", session: "a", role: "worker" },
		{ host: "the-closet", session: "b", role: "orchestrator" },
	],
});

it("uses the queue agent first, then a preset, then the session kind", () => {
	expect(pilotRole(roles, { id: "a", kind: "worker" })).toBe("planner");
	expect(pilotRole(roles, { id: "b", kind: "worker" }, "paired")).toBe("orchestrator");
	expect(pilotRole(roles, { id: "b", kind: "worker" })).toBe("worker");
	expect(pilotRole(roles, { id: "c", kind: "orchestrator" }, "paired")).toBe("orchestrator");
	expect(pilotRole(new Map(), { id: "d", kind: undefined })).toBe("worker");
});

it("writes roles in sentence case", () => {
	expect(pilotRoleLabel("planner")).toBe("Planner");
	expect(pilotRoleLabel("")).toBe("Other");
});

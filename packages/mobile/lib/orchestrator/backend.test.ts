// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("expo-crypto", () => { let n = 0; return { randomUUID: () => `key-${++n}` }; });
vi.mock("../api", () => ({ ApiError: class ApiError extends Error {} }));
vi.mock("../cloud/CloudProvider", () => ({ useCloud: vi.fn() }));
vi.mock("../cloud/agents", () => ({ defaultCloudAgent: () => "claude-code" }));
vi.mock("../cloud/client", () => ({ collectPages: vi.fn() }));
vi.mock("../cloud/mapping", async (original) => ({ ...(await original<typeof import("../cloud/mapping")>()), cloudProjectInfo: (project: unknown) => project }));

import { canManageCloudOrchestrator, cloudOrchestrators, sameTimeZone } from "./backend";

const input = { name: "QA", color: "blue.drummer", objective: "Test it.", objectiveTemplate: "qa-engineer" };
const backendWith = (client: object, features: string[] = []) => cloudOrchestrators({ client: client as never, orgId: "org", connections: [], features, onProject: vi.fn() });

describe("Cloud orchestrators", () => {
	it("asks again under the same key after a lost answer, and a new one once it was made", async () => {
		const createOrchestrator = vi.fn().mockRejectedValueOnce(new Error("Network request failed")).mockResolvedValue({ project: { id: "p1" } });
		const backend = backendWith({ createOrchestrator });
		await expect(backend.create(input)).rejects.toThrow();
		await expect(backend.create(input)).resolves.toBe("p1");
		await backend.create(input);
		const keys = createOrchestrator.mock.calls.map((call) => call[2]);
		expect(keys[1]).toBe(keys[0]);
		expect(keys[2]).not.toBe(keys[0]);
	});

	it("moves the caller's own orchestrator to V2 before its chat starts, once while it starts, and again if it went back", async () => {
		const project = { id: "p1", privateOrchestrator: true, orchestratorMode: "v1" };
		const getProject = vi.fn(async () => ({ project: { ...project } }));
		const setOrchestratorMode = vi.fn(async (_org: string, _id: string, mode: string) => { project.orchestratorMode = mode; return { project: { ...project } }; });
		const startedAs: string[] = [];
		const ensureChatOrchestrator = vi.fn(async () => { startedAs.push(project.orchestratorMode); return { state: startedAs.length % 2 ? "switching" : "ready", session: { id: "s1" } }; });
		const backend = backendWith({ getProject, setOrchestratorMode, ensureChatOrchestrator });
		await backend.ensureChat("p1");
		await backend.ensureChat("p1");
		expect(setOrchestratorMode).toHaveBeenCalledTimes(1);
		expect(getProject).toHaveBeenCalledTimes(1);
		project.orchestratorMode = "v1";
		await backend.ensureChat("p1");
		expect(startedAs).toEqual(["v2", "v2", "v2"]);
	});

	it("leaves a shared project's mode to its creator", async () => {
		const setOrchestratorMode = vi.fn();
		await backendWith({ getProject: async () => ({ project: { id: "p2", orchestratorMode: "v1" } }), setOrchestratorMode, ensureChatOrchestrator: async () => ({ state: "ready", session: { id: "s2" } }) }).ensureChat("p2");
		expect(setOrchestratorMode).not.toHaveBeenCalled();
	});

	it("names the objective's template only to a control plane that knows it", async () => {
		const createOrchestrator = vi.fn().mockResolvedValue({ project: { id: "p1" } });
		await backendWith({ createOrchestrator }).create(input);
		await backendWith({ createOrchestrator }, ["orchestrator.objectives"]).create(input);
		expect(createOrchestrator.mock.calls.map((call) => "objectiveTemplate" in call[1])).toEqual([false, true]);
	});

	it("lets the owner of a private one, or an organization's owner or admin, change it", () => {
		expect(canManageCloudOrchestrator({ privateOrchestrator: true }, "member")).toBe(true);
		expect(canManageCloudOrchestrator({}, "member")).toBe(false);
		expect(canManageCloudOrchestrator({}, "admin")).toBe(true);
	});

	it("knows one zone by its old and new names", () => {
		expect(sameTimeZone("Asia/Calcutta", "Asia/Kolkata")).toBe(true);
		expect(sameTimeZone("Asia/Calcutta", "Europe/Berlin")).toBe(false);
	});
});

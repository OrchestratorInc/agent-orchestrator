// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ getProjects: vi.fn(), setOrchestratorAgent: vi.fn(), setOrchestratorIdentity: vi.fn() }));
vi.mock("../api", () => api);

import { recoverLostCreate, type LostCreate } from "./lostCreate";
import type { ServerConfig } from "../config";

const config = { host: "ao.test", httpPort: "3011", muxPort: "3011", secure: false, password: "secret12" } as ServerConfig;
const made = { name: "Ops", look: "blue.conductor", objective: "" };

describe("recovering a lost Create", () => {
	it("keeps the orchestrator it found at once, and its new agent only once the machine took it", async () => {
		api.getProjects.mockResolvedValue([{ id: "p-9", name: "Ops", rootManaged: true, identity: { name: "Ops", color: "blue.conductor" } }]);
		api.setOrchestratorAgent.mockRejectedValueOnce(Object.assign(new Error("config changed"), { status: 409 })).mockResolvedValueOnce(undefined);
		let lost: LostCreate = { ...made, known: new Set(), agent: { id: "claude-code" } };
		const keep = (next: LostCreate) => { lost = next; };

		await expect(recoverLostCreate(config, lost, made, { id: "codex", effort: "high" }, keep)).rejects.toThrow("config changed");
		expect(lost).toMatchObject({ projectId: "p-9", agent: { id: "claude-code" } });

		await expect(recoverLostCreate(config, lost, made, { id: "codex", effort: "high" }, keep)).resolves.toBe("p-9");
		expect(api.setOrchestratorAgent).toHaveBeenCalledTimes(2);
		expect(api.setOrchestratorAgent).toHaveBeenLastCalledWith(config, "p-9", { id: "codex", effort: "high" });
		expect(lost).toMatchObject({ projectId: "p-9", agent: { id: "codex", effort: "high" } });

		await recoverLostCreate(config, lost, made, { id: "codex", effort: "high" }, keep);
		expect(api.setOrchestratorAgent).toHaveBeenCalledTimes(2);
	});

	it("sets the agent picked again after a change the machine made but never answered, even when it is the one it last confirmed", async () => {
		api.getProjects.mockResolvedValue([{ id: "p-9", name: "Ops", rootManaged: true, identity: { name: "Ops", color: "blue.conductor" } }]);
		api.setOrchestratorAgent.mockReset().mockRejectedValueOnce(new Error("Network request failed")).mockResolvedValueOnce(undefined);
		let lost: LostCreate = { ...made, known: new Set(), agent: { id: "claude-code" } };
		const keep = (next: LostCreate) => { lost = next; };

		await expect(recoverLostCreate(config, lost, made, { id: "codex" }, keep)).rejects.toThrow("Network request failed");
		expect(lost).toMatchObject({ projectId: "p-9", agent: { id: "claude-code" }, agentUnconfirmed: true });

		await expect(recoverLostCreate(config, lost, made, { id: "claude-code" }, keep)).resolves.toBe("p-9");
		expect(api.setOrchestratorAgent).toHaveBeenLastCalledWith(config, "p-9", { id: "claude-code" });
		expect(lost).toMatchObject({ agent: { id: "claude-code" }, agentUnconfirmed: false });

		await recoverLostCreate(config, lost, made, { id: "claude-code" }, keep);
		expect(api.setOrchestratorAgent).toHaveBeenCalledTimes(2);
	});
});

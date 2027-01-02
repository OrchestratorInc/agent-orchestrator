// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { recoverLostCreate, type LostCreate } from "./lostCreate";

const backend = { listProjects: vi.fn(), saveIdentity: vi.fn(), setAgent: vi.fn() };
const made = { name: "Ops", look: "blue.conductor", objective: "" };

describe("recovering a lost Create", () => {
	it("keeps the orchestrator it found at once, and its new agent only once the machine took it", async () => {
		backend.listProjects.mockResolvedValue([{ id: "p-9", name: "Ops", rootManaged: true, identity: { name: "Ops", color: "blue.conductor" } }]);
		backend.setAgent.mockRejectedValueOnce(Object.assign(new Error("config changed"), { status: 409 })).mockResolvedValueOnce(undefined);
		let lost: LostCreate = { ...made, known: new Set(), agent: { id: "claude-code" } };
		const keep = (next: LostCreate) => { lost = next; };

		await expect(recoverLostCreate(backend, lost, made, { id: "codex", effort: "high" }, keep)).rejects.toThrow("config changed");
		expect(lost).toMatchObject({ projectId: "p-9", agent: { id: "claude-code" } });

		await expect(recoverLostCreate(backend, lost, made, { id: "codex", effort: "high" }, keep)).resolves.toBe("p-9");
		expect(backend.setAgent).toHaveBeenCalledTimes(2);
		expect(backend.setAgent).toHaveBeenLastCalledWith("p-9", { id: "codex", effort: "high" });
		expect(lost).toMatchObject({ projectId: "p-9", agent: { id: "codex", effort: "high" } });

		await recoverLostCreate(backend, lost, made, { id: "codex", effort: "high" }, keep);
		expect(backend.setAgent).toHaveBeenCalledTimes(2);
	});

	it("sets the agent picked again after a change the machine made but never answered, even when it is the one it last confirmed", async () => {
		backend.listProjects.mockResolvedValue([{ id: "p-9", name: "Ops", rootManaged: true, identity: { name: "Ops", color: "blue.conductor" } }]);
		backend.setAgent.mockReset().mockRejectedValueOnce(new Error("Network request failed")).mockResolvedValueOnce(undefined);
		let lost: LostCreate = { ...made, known: new Set(), agent: { id: "claude-code" } };
		const keep = (next: LostCreate) => { lost = next; };

		await expect(recoverLostCreate(backend, lost, made, { id: "codex" }, keep)).rejects.toThrow("Network request failed");
		expect(lost).toMatchObject({ projectId: "p-9", agent: { id: "claude-code" }, agentUnconfirmed: true });

		await expect(recoverLostCreate(backend, lost, made, { id: "claude-code" }, keep)).resolves.toBe("p-9");
		expect(backend.setAgent).toHaveBeenLastCalledWith("p-9", { id: "claude-code" });
		expect(lost).toMatchObject({ agent: { id: "claude-code" }, agentUnconfirmed: false });

		await recoverLostCreate(backend, lost, made, { id: "claude-code" }, keep);
		expect(backend.setAgent).toHaveBeenCalledTimes(2);
	});
});

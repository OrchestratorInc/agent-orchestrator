import { describe, expect, it } from "vitest";
import type { DashboardSession, OrchestratorLink } from "../api";
import { orchestratorSession, workerOwner, workerOwnerIndex } from "./workerOwner";

const orchestrator = (over: Partial<OrchestratorLink & { hostId: string }>): OrchestratorLink & { hostId: string } => ({
	id: "orc-1", projectId: "p-1", projectName: "app", mode: "chat", hostId: "host-a",
	identity: { name: "QA", nameSet: true, color: "teal.tuner", setUp: true, chatUnsupported: false },
	...over,
});
const worker = (parentSessionId?: string) => ({ id: "w-1", projectId: "p-1", status: null, ...(parentSessionId ? { parentSessionId } : {}) }) as unknown as DashboardSession;

describe("worker owners", () => {
	it("names the V2 orchestrator that started a worker, on the worker's machine", () => {
		const index = workerOwnerIndex([orchestrator({}), orchestrator({ id: "orc-1", hostId: "host-b", identity: undefined })], () => "v2");
		expect(workerOwner(index, worker("orc-1"), "host-a")).toEqual({ name: "QA", look: "teal.tuner" });
		expect(workerOwner(index, worker("orc-1"), "host-b")).toBeUndefined();
		expect(workerOwner(index, worker("orc-1"), undefined)).toBeUndefined();
	});

	it("has none for a worker the user started, or on a V1 machine", () => {
		const index = workerOwnerIndex([orchestrator({})], (hostId) => (hostId === "host-a" ? "v1" : "v2"));
		expect(workerOwner(index, worker("orc-1"), "host-a")).toBeUndefined();
		expect(workerOwner(workerOwnerIndex([orchestrator({})], () => "v2"), worker(), "host-a")).toBeUndefined();
	});

	it("knows a V2 orchestrator's own session, as its notifications name it", () => {
		const index = workerOwnerIndex([orchestrator({})], () => "v2");
		expect(orchestratorSession(index, "host-a", "orc-1")).toEqual({ name: "QA", look: "teal.tuner" });
		expect(orchestratorSession(index, "host-a", "w-1")).toBeUndefined();
		expect(orchestratorSession(index, "host-a", undefined)).toBeUndefined();
	});
});

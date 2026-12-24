import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "./cloud-cp";
import { ensureCloudTwin } from "./cloud-twin";

const identity = { orchestratorId: "orc_1", name: "Ops", color: "blue" };
const page = (items: unknown[], nextCursor?: string) => ({ items, page: { hasMore: Boolean(nextCursor), nextCursor } });
const twin = (id: string, orchestratorId = "orc_1") => ({ id, identity: { orchestratorId } });
const cloud = {
	createOrchestrator: vi.fn(),
	listProjects: vi.fn(),
	listProjectRepositories: vi.fn(),
	addProjectRepository: vi.fn(),
};
const ensure = (repos: string[] = [], known?: string) => ensureCloudTwin(cloud as unknown as Parameters<typeof ensureCloudTwin>[0], "org", identity, repos, known);
const refuse = (code: string) => new CloudCpError(code, { status: 409, code });

beforeEach(() => {
	for (const mock of Object.values(cloud)) mock.mockReset();
	cloud.listProjects.mockResolvedValue(page([]));
	cloud.listProjectRepositories.mockResolvedValue({ repositories: [] });
	cloud.createOrchestrator.mockResolvedValue({ project: { id: "new" } });
});

describe("ensureCloudTwin", () => {
	it("makes the Cloud project under the orchestrator's own id, with its repositories in order", async () => {
		expect(await ensure(["1", "2"])).toBe("new");
		expect(cloud.createOrchestrator).toHaveBeenCalledWith("org", { name: "Ops", color: "blue", orchestratorId: "orc_1" }, { idempotencyKey: "twin-orc_1-1" });
		expect(cloud.addProjectRepository.mock.calls.map((call) => call[2])).toEqual(["1", "2"]);
	});

	it("finds the one it made before, past the first page, and adds only what is missing", async () => {
		cloud.listProjects.mockResolvedValueOnce(page([twin("other", "orc_9")], "next")).mockResolvedValueOnce(page([twin("mine")]));
		cloud.listProjectRepositories.mockResolvedValue({ repositories: [{ githubRepositoryId: "1" }] });
		expect(await ensure(["1", "2"])).toBe("mine");
		expect(cloud.createOrchestrator).not.toHaveBeenCalled();
		expect(cloud.addProjectRepository.mock.calls.map((call) => call[2])).toEqual(["2"]);
	});

	it("looks nothing up for a known one", async () => {
		expect(await ensure([], "known")).toBe("known");
		expect(cloud.listProjects).not.toHaveBeenCalled();
	});

	it("takes another name when that one is taken, and a new id when the old project was removed", async () => {
		cloud.createOrchestrator.mockRejectedValueOnce(refuse("orchestrator_name_taken")).mockRejectedValueOnce(refuse("orchestrator_id_taken"));
		expect(await ensure()).toBe("new");
		expect(cloud.createOrchestrator.mock.calls.map((call) => call[1])).toEqual([
			{ name: "Ops", color: "blue", orchestratorId: "orc_1" },
			{ name: "Ops 2", color: "blue", orchestratorId: "orc_1" },
			{ name: "Ops 3", color: "blue" },
		]);
	});

	it("gives up on another failure, and after a few names", async () => {
		cloud.createOrchestrator.mockRejectedValueOnce(refuse("forbidden"));
		await expect(ensure()).rejects.toThrow("forbidden");
		cloud.createOrchestrator.mockReset().mockRejectedValue(refuse("orchestrator_name_taken"));
		await expect(ensure()).rejects.toThrow("orchestrator_name_taken");
		expect(cloud.createOrchestrator).toHaveBeenCalledTimes(5);
	});
});

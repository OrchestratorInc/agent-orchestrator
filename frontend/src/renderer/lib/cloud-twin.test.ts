import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "./cloud-cp";
import { ensureCloudTwin, permanentIdentity } from "./cloud-twin";

const { patch, get } = vi.hoisted(() => ({ patch: vi.fn(), get: vi.fn() }));
vi.mock("./host-clients", () => ({ clientForSessionHost: () => ({ PATCH: patch, GET: get }) }));

const identity = { orchestratorId: "orc_1", name: "Ops", color: "blue" };
const page = (items: unknown[], nextCursor?: string) => ({ items, page: { hasMore: Boolean(nextCursor), nextCursor } });
const twin = (id: string, orchestratorId = "orc_1") => ({ id, identity: { orchestratorId } });
const cloud = {
	createOrchestrator: vi.fn(),
	listProjects: vi.fn(),
	listProjectRepositories: vi.fn(),
	addProjectRepository: vi.fn(),
	setOrchestratorMode: vi.fn(),
	updateProjectSettings: vi.fn(),
};
const ensure = (repos: string[] = [], known?: Parameters<typeof ensureCloudTwin>[5]) => ensureCloudTwin(cloud as unknown as Parameters<typeof ensureCloudTwin>[0], "org", "ops", identity, repos, known);
const refuse = (code: string) => new CloudCpError(code, { status: 409, code });

beforeEach(() => {
	for (const mock of Object.values(cloud)) mock.mockReset();
	cloud.listProjects.mockResolvedValue(page([]));
	cloud.listProjectRepositories.mockResolvedValue({ repositories: [] });
	cloud.createOrchestrator.mockResolvedValue({ project: { id: "new" } });
	cloud.updateProjectSettings.mockResolvedValue({});
	get.mockReset().mockResolvedValue({ data: { project: { id: "ops" } } });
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

	it("runs the same version there before anything starts: a new Cloud project begins on V1", async () => {
		cloud.setOrchestratorMode.mockRejectedValueOnce(new CloudCpError("bad gateway", { status: 502 }));
		await expect(ensure(["1"])).rejects.toMatchObject({ status: 502 });
		expect(cloud.addProjectRepository).not.toHaveBeenCalled();
		expect(await ensure(["1"])).toBe("new");
		expect(cloud.setOrchestratorMode).toHaveBeenLastCalledWith("org", "new", "v2");
		cloud.setOrchestratorMode.mockClear();
		cloud.listProjects.mockResolvedValue(page([{ ...twin("mine"), orchestratorMode: "v2" }]));
		await ensure();
		expect(cloud.setOrchestratorMode).not.toHaveBeenCalled();
		await ensure([], { id: "known", orchestratorMode: "v1" });
		expect(cloud.setOrchestratorMode).toHaveBeenCalledWith("org", "known", "v2");
	});

	it("gives a new one the agents and models chosen here, and never touches those of one that exists", async () => {
		const chosen = (config: unknown, agent = "claude-code") => get.mockResolvedValueOnce({ data: { project: { id: "ops", agent, config } } });
		chosen({ worker: { agentConfig: { model: "claude-haiku-5-5", effort: "high", permissions: "auto" } }, orchestrator: { agent: "opencode-v2" } });
		await ensure();
		expect(get).toHaveBeenCalledWith("/api/v1/projects/{id}", { params: { path: { id: "ops" } } });
		expect(cloud.updateProjectSettings.mock.calls).toEqual([["org", "new", { config: {
			worker: { agent: "claude-code", agentConfig: { model: "claude-haiku-5-5", effort: "high" } },
			orchestrator: { agent: "opencode" },
		} }]]);

		cloud.updateProjectSettings.mockClear();
		chosen({ agentConfig: { model: "gpt-5.6" }, worker: { agent: "goose" } }, "codex"); // goose runs on this computer only
		await ensure();
		expect(cloud.updateProjectSettings.mock.calls[0]?.[2]).toEqual({ config: { orchestrator: { agent: "codex", agentConfig: { model: "gpt-5.6" } } } });

		cloud.updateProjectSettings.mockClear();
		chosen({ worker: { agentConfig: { permissions: "auto" } } });
		await ensure();
		cloud.listProjects.mockResolvedValue(page([twin("mine")]));
		await ensure();
		await ensure([], { id: "known" });
		expect(cloud.updateProjectSettings).not.toHaveBeenCalled();
	});

	it("goes on with Cloud's own agents when the choices cannot be read or are refused", async () => {
		get.mockRejectedValueOnce(new Error("offline"));
		expect(await ensure(["1"])).toBe("new");
		get.mockResolvedValueOnce({ data: { project: { id: "ops", agent: "codex", config: { worker: { agentConfig: { effort: "max" } } } } } });
		cloud.updateProjectSettings.mockRejectedValueOnce(refuse("invalid_request"));
		expect(await ensure(["1"])).toBe("new");
		expect(cloud.addProjectRepository).toHaveBeenCalledTimes(2);
	});

	it("looks nothing up for a known one", async () => {
		expect(await ensure([], { id: "known", orchestratorMode: "v2" })).toBe("known");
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

describe("permanentIdentity", () => {
	beforeEach(() => patch.mockReset());

	it("asks this computer for the id of an orchestrator that was never used, so a second try finds the first one's Cloud project", async () => {
		patch.mockResolvedValue({ data: { project: { identity } } });
		expect(await permanentIdentity({ id: "web", identity: { name: "Ops", color: "blue" } })).toEqual(identity);
		expect(patch).toHaveBeenCalledWith("/api/v1/projects/{id}/identity", { params: { path: { id: "web" } }, body: {} });
	});

	it("leaves one that has its id alone, and passes a refusal on", async () => {
		expect(await permanentIdentity({ id: "web", identity })).toBe(identity);
		expect(await permanentIdentity({ id: "web" })).toBeUndefined();
		expect(patch).not.toHaveBeenCalled();
		patch.mockResolvedValue({ error: { code: "PROJECT_CONFIG_UNREADABLE" } });
		await expect(permanentIdentity({ id: "web", identity: { name: "Ops", color: "blue" } })).rejects.toMatchObject({ code: "PROJECT_CONFIG_UNREADABLE" });
	});
});

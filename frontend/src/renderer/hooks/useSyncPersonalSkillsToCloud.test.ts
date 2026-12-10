import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp/errors";
import type { CloudCpClient } from "../lib/cloud-cp/client";

const get = vi.fn();
vi.mock("../lib/api-client", () => ({ apiClient: { GET: (...args: unknown[]) => get(...args) } }));
const { syncPersonalSkillsToCloud } = await import("./useSyncPersonalSkillsToCloud");

function cloud(library: { enabled: boolean; skills: Array<{ folder: string; hash: string; source: "laptop" | "cloud" }> }) {
	return {
		listPersonalSkills: vi.fn(async () => ({ preloadCount: 15, usedBytes: 0, limitBytes: 15 << 20, ...library, skills: library.skills.map((skill) => ({ name: skill.folder, description: "", bytes: 1, files: 1, ...skill })) })),
		putPersonalSkill: vi.fn(async (_folder: string, _bundle: Blob, _hash: string, _options?: unknown) => ({})),
		deletePersonalSkill: vi.fn(async (_folder: string, _options?: unknown) => undefined),
		putPersonalSkillSettings: vi.fn(async (_body: { enabled?: boolean }, _options?: unknown) => ({})),
	};
}

function local(enabled: boolean, skills: Array<{ folder: string; hash: string }>) {
	get.mockImplementation(async (path: unknown) => { return String(path).endsWith("/bundle")
		? { data: new Blob(["gz"]) }
		: { data: { enabled, skills: skills.map((skill) => ({ name: skill.folder, description: "", packedBytes: 2, files: 1, ...skill })) } }; });
}

describe("syncPersonalSkillsToCloud", () => {
	beforeEach(() => get.mockReset());

	it("uploads changed skills, keeps Cloud's own, drops removed ones and turns skills on", async () => {
		local(true, [{ folder: "same", hash: "a" }, { folder: "changed", hash: "new" }, { folder: "made-in-cloud", hash: "x" }]);
		const cp = cloud({ enabled: false, skills: [
			{ folder: "same", hash: "a", source: "laptop" },
			{ folder: "changed", hash: "old", source: "laptop" },
			{ folder: "made-in-cloud", hash: "y", source: "cloud" },
			{ folder: "gone", hash: "g", source: "laptop" },
		] });
		await syncPersonalSkillsToCloud(cp as unknown as CloudCpClient);
		expect(cp.putPersonalSkill.mock.calls.map((call) => call[0])).toEqual(["changed"]);
		expect(cp.deletePersonalSkill.mock.calls.map((call) => call[0])).toEqual(["gone"]);
		expect(cp.putPersonalSkillSettings).toHaveBeenCalledWith({ enabled: true }, expect.anything());
	});

	it("turns Cloud skills off while sharing is off", async () => {
		local(false, []);
		const cp = cloud({ enabled: true, skills: [] });
		await syncPersonalSkillsToCloud(cp as unknown as CloudCpClient);
		expect(cp.putPersonalSkillSettings).toHaveBeenCalledWith({ enabled: false }, expect.anything());
		expect(cp.listPersonalSkills).not.toHaveBeenCalled();
	});

	it("stops uploading once the library is full", async () => {
		local(true, [{ folder: "one", hash: "1" }, { folder: "two", hash: "2" }]);
		const cp = cloud({ enabled: true, skills: [] });
		cp.putPersonalSkill.mockRejectedValueOnce(new CloudCpError("full", { status: 413, code: "skill_library_full" }));
		await syncPersonalSkillsToCloud(cp as unknown as CloudCpClient);
		expect(cp.putPersonalSkill).toHaveBeenCalledTimes(1);
	});
});

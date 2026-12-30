import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudSkillUploadError } from "../lib/cloud-personal-skills";

const get = vi.fn();
vi.mock("../lib/api-client", () => ({ apiClient: { GET: (...args: unknown[]) => get(...args) } }));
const { syncPersonalSkillsToCloud } = await import("./useSyncPersonalSkillsToCloud");

const DEVICE = "a".repeat(32);
const OTHER = "b".repeat(32);

type Stored = { folder: string; hash: string; source: "laptop" | "cloud"; device?: string | null };

function deps(enabled: boolean, stored: Stored[], upload = vi.fn(async (_folder: string, _device: string, _bundle: Uint8Array, _hash: string, _signal?: AbortSignal) => undefined)) {
	return {
		cloud: {
			listPersonalSkills: vi.fn(async (_options?: unknown) => ({
				enabled, orgIds: [], preloadCount: 15, usedBytes: 0, limitBytes: 15 << 20, maxSkills: 200,
				skills: stored.map((skill) => ({ name: skill.folder, description: "", bytes: 1, files: 1, device: null, ...skill })),
			})),
			deletePersonalSkill: vi.fn(async (_folder: string, _only?: unknown, _options?: unknown) => undefined),
		},
		upload,
	};
}

function local(skills: Array<{ folder: string; hash: string }>, unreadable: string[] = []) {
	get.mockImplementation(async (path: unknown) => String(path).endsWith("/bundle")
		? { data: new Uint8Array([31, 139]).buffer, response: new Response(null, { headers: { "X-AO-Skill-SHA256": "h" } }) }
		: {
			data: {
				device: DEVICE,
				skills: skills.map((skill) => ({ name: skill.folder, description: "", bytes: 2, files: 1, ...skill })),
				unreadable: unreadable.map((folder) => ({ folder, reason: "no frontmatter" })),
			},
			response: new Response(null),
		});
}

describe("syncPersonalSkillsToCloud", () => {
	beforeEach(() => get.mockReset());

	it("reads and sends nothing while Cloud skills are off", async () => {
		local([{ folder: "deploy", hash: "a" }]);
		const d = deps(false, [{ folder: "old", hash: "o", source: "laptop", device: DEVICE }]);
		expect(await syncPersonalSkillsToCloud(d)).toEqual({ enabled: false, device: "", skipped: [] });
		expect(get).not.toHaveBeenCalled();
		expect(d.upload).not.toHaveBeenCalled();
		expect(d.cloud.deletePersonalSkill).not.toHaveBeenCalled();
	});

	it("uploads changed skills and removes only this computer's removed ones", async () => {
		local([{ folder: "same", hash: "a" }, { folder: "changed", hash: "new" }, { folder: "made-in-cloud", hash: "x" }, { folder: "theirs", hash: "t" }], ["half-edited"]);
		const d = deps(true, [
			{ folder: "same", hash: "a", source: "laptop", device: DEVICE },
			{ folder: "changed", hash: "old", source: "laptop", device: DEVICE },
			{ folder: "made-in-cloud", hash: "y", source: "cloud" },
			{ folder: "theirs", hash: "u", source: "laptop", device: OTHER },
			{ folder: "half-edited", hash: "h", source: "laptop", device: DEVICE },
			{ folder: "gone", hash: "g", source: "laptop", device: DEVICE },
			{ folder: "gone-elsewhere", hash: "g", source: "laptop", device: OTHER },
		]);
		const result = await syncPersonalSkillsToCloud(d);
		expect(d.upload.mock.calls.map((call) => [call[0], call[1], call[3]])).toEqual([["changed", DEVICE, "h"]]);
		expect(d.upload.mock.calls[0]?.[2]).toBeInstanceOf(Uint8Array);
		expect(d.cloud.deletePersonalSkill.mock.calls.map((call) => [call[0], call[1]])).toEqual([["gone", { source: "laptop", device: DEVICE }]]);
		expect(result.skipped.map((skip) => [skip.folder, skip.reason])).toEqual([
			["half-edited", "unreadable"], ["made-in-cloud", "elsewhere"], ["theirs", "elsewhere"],
		]);
	});

	it("keeps every local skill's Cloud copy when the library fills up", async () => {
		local([{ folder: "a-new", hash: "n" }, { folder: "b-new", hash: "m" }, { folder: "z-existing", hash: "z2" }, { folder: "_bad", hash: "q" }]);
		const upload = vi.fn(async () => {
			throw new CloudSkillUploadError(413, "skill_library_full", "full");
		});
		const d = deps(true, [{ folder: "z-existing", hash: "z1", source: "laptop", device: DEVICE }], upload);
		const result = await syncPersonalSkillsToCloud(d);
		expect(upload).toHaveBeenCalledTimes(1);
		expect(d.cloud.deletePersonalSkill).not.toHaveBeenCalled();
		expect(result.skipped.map((skip) => [skip.folder, skip.reason])).toEqual([
			["a-new", "full"], ["b-new", "full"], ["z-existing", "full"], ["_bad", "folder"],
		]);
	});

	it("says which file kept a skill back, and treats a hash the renderer cannot read as one", async () => {
		get.mockImplementation(async (path: unknown, init: { params?: { path?: { folder?: string } } }) => {
			if (!String(path).endsWith("/bundle")) {
				return { data: { device: DEVICE, skills: ["hidden-hash", "locked"].map((folder) => ({ folder, name: folder, description: "", hash: folder, bytes: 2, files: 1 })), unreadable: [] }, response: new Response(null) };
			}
			if (init.params?.path?.folder === "locked") {
				return { error: { error: "unprocessable", code: "SKILL_NOT_PACKABLE", message: "scripts/run.sh: permission denied" }, response: new Response(null, { status: 422 }) };
			}
			return { data: new Uint8Array([31, 139]).buffer, response: new Response(null) };
		});
		const d = deps(true, []);
		const result = await syncPersonalSkillsToCloud(d);
		expect(d.upload).not.toHaveBeenCalled();
		expect(result.skipped).toEqual([
			{ folder: "hidden-hash", reason: "unreadable", message: "the skill was packed without its hash" },
			{ folder: "locked", reason: "unreadable", message: "scripts/run.sh: permission denied" },
		]);
	});

	it("stops on a control plane that cannot answer", async () => {
		local([{ folder: "deploy", hash: "a" }]);
		const d = deps(true, [], vi.fn(async () => {
			throw new CloudSkillUploadError(503, "", "down");
		}));
		await expect(syncPersonalSkillsToCloud(d)).rejects.toThrow("down");
	});
});

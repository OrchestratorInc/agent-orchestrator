// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestBinary, cancelBinary } = vi.hoisted(() => ({ requestBinary: vi.fn(), cancelBinary: vi.fn() }));
vi.mock("./bridge", () => ({ aoBridge: { cloudCp: { requestBinary, cancelBinary } } }));
const { CloudSkillUploadError, uploadCloudPersonalSkill } = await import("./cloud-personal-skills");

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("uploadCloudPersonalSkill", () => {
	beforeEach(() => requestBinary.mockReset());

	it("sends the bundle's bytes through main's binary channel", async () => {
		requestBinary.mockResolvedValue({ status: 200, headers: {}, body: encode({ folder: "deploy" }) });
		const bundle = new Uint8Array([31, 139, 8, 0]);
		await uploadCloudPersonalSkill("https://cp.example", "deploy", { source: "laptop", device: "a".repeat(32) }, bundle, "f".repeat(64));
		const init = requestBinary.mock.calls[0]?.[0];
		expect(init.method).toBe("PUT");
		expect(init.path).toBe(`/api/cloud/v1/me/skills/deploy?source=laptop&device=${"a".repeat(32)}`);
		expect(init.headers).toEqual({ "Content-Type": "application/gzip", "X-AO-Skill-SHA256": "f".repeat(64) });
		expect(init.body).toBe(bundle);
		expect(init).not.toHaveProperty("account");
	});

	it("adds a skill added in Cloud for the account that started it", async () => {
		requestBinary.mockResolvedValue({ status: 200, headers: {}, body: encode({ folder: "deploy" }) });
		await uploadCloudPersonalSkill("https://cp.example", "deploy", { source: "cloud" }, new Uint8Array([1]), "f".repeat(64), undefined, "user-1");
		const init = requestBinary.mock.calls[0]?.[0];
		expect(init.path).toBe("/api/cloud/v1/me/skills/deploy?source=cloud");
		expect(init.account).toBe("user-1");
	});

	it("throws the control plane's refusal with its code", async () => {
		requestBinary.mockResolvedValue({ status: 409, headers: {}, body: encode({ code: "skill_source_conflict", message: "Taken." }) });
		const failure = await uploadCloudPersonalSkill("https://cp.example", "deploy", { source: "laptop", device: "a".repeat(32) }, new Uint8Array([1]), "f".repeat(64)).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(CloudSkillUploadError);
		expect(failure).toMatchObject({ status: 409, code: "skill_source_conflict", message: "Taken." });
	});
});

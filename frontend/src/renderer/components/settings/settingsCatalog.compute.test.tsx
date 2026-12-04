import { describe, expect, it } from "vitest";
import { cloudOrchestratorComputeConnectionId } from "../../lib/cloud-orchestrator";
import { settingsSurface } from "../../lib/ui-surfaces";
import { visibleGlobalSettings } from "./settingsCatalog";

const context = { cloudEnabled: true, diagnostics: false, customCoder: false, selfServeBilling: false };
const hasCompute = (overrides: Partial<Parameters<typeof visibleGlobalSettings>[0]>) =>
	visibleGlobalSettings({ ...context, ...overrides }).some((item) => item.id === "compute");

describe("Settings > Compute", () => {
	it("shows only with byo_compute for an admin, and only with Cloud on", () => {
		expect(hasCompute({ byoCompute: true })).toBe(true);
		expect(hasCompute({ byoCompute: false })).toBe(false);
		expect(hasCompute({})).toBe(false);
		expect(hasCompute({ cloudEnabled: false, byoCompute: true })).toBe(false);
	});

	it("reports its own surface", () => {
		expect(settingsSurface("compute")).toBe("settings_compute");
	});
});

describe("an orchestrator's compute", () => {
	it("is the project's default while the org has byo_compute, which its workers then inherit", () => {
		const project = { config: { defaultComputeConnectionId: "c-1" } };
		expect(cloudOrchestratorComputeConnectionId(project, ["byo_compute"])).toBe("c-1");
		expect(cloudOrchestratorComputeConnectionId(project, [])).toBeUndefined();
		expect(cloudOrchestratorComputeConnectionId({ config: {} }, ["byo_compute"])).toBeUndefined();
		expect(cloudOrchestratorComputeConnectionId(undefined, ["byo_compute"])).toBeUndefined();
	});
});

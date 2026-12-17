import { describe, expect, it } from "vitest";
import { cloudSettingsStatus } from "./settingsStatus";

const ready = { status: "ready" as const, connections: [], connectionsLoaded: true };

describe("cloudSettingsStatus", () => {
	it("says no agent is connected", () => {
		expect(cloudSettingsStatus(ready)).toEqual({ label: "No coding agent connected", tone: "default" });
	});

	it("leads with the free first hour while no agent is connected", () => {
		expect(cloudSettingsStatus(ready, "1 hour free")).toEqual({ label: "1 hour free · Connect a coding agent", tone: "default" });
	});
});

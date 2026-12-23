import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => new Map<string, string>());
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => storage.get(key) ?? null,
	setItem: async (key: string, value: string) => { storage.set(key, value); },
} }));

import {
	claimOrchestratorModeRefresh,
	forgetOrchestratorMode,
	loadOrchestratorModes,
	ORCHESTRATOR_MODE_REFRESH_MS,
	orchestratorModeFor,
	parseOrchestratorMode,
	releaseOrchestratorModeRefresh,
	resetOrchestratorModesForTest,
	setOrchestratorMode,
} from "./orchestratorMode";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const saved = () => JSON.parse(storage.get("ao.orchestratorModes") ?? "{}") as Record<string, string>;

beforeEach(() => {
	storage.clear();
	resetOrchestratorModesForTest();
});

describe("orchestrator mode", () => {
	it("reads a machine's settings mode, and none from a machine before V2", () => {
		expect(parseOrchestratorMode("v2")).toBe("v2");
		expect(parseOrchestratorMode("v1")).toBe("v1");
		expect(parseOrchestratorMode(undefined)).toBeUndefined();
		expect(parseOrchestratorMode("v3")).toBeUndefined();
	});

	it("is v1 for a machine it has not heard from, and for no machine", () => {
		expect(orchestratorModeFor("host-a")).toBe("v1");
		expect(orchestratorModeFor(undefined)).toBe("v1");
	});

	it("asks a machine at most once a minute, and again after a failed read", () => {
		expect(claimOrchestratorModeRefresh("host-a", 1_000)).toBe(true);
		expect(claimOrchestratorModeRefresh("host-a", 1_000 + ORCHESTRATOR_MODE_REFRESH_MS - 1)).toBe(false);
		releaseOrchestratorModeRefresh("host-a");
		expect(claimOrchestratorModeRefresh("host-a", 2_000)).toBe(true);
		expect(claimOrchestratorModeRefresh("host-b", 2_000)).toBe(true);
	});

	it("keeps saved machines when a new mode is saved before they are read", async () => {
		storage.set("ao.orchestratorModes", JSON.stringify({ "host-a": "v2" }));
		setOrchestratorMode("host-b", "v2");
		await flush();
		expect(saved()).toEqual({ "host-a": "v2", "host-b": "v2" });
		expect(orchestratorModeFor("host-a")).toBe("v2");
	});

	it("lets a mode the poll set win over the saved one", async () => {
		storage.set("ao.orchestratorModes", JSON.stringify({ "host-a": "v2" }));
		setOrchestratorMode("host-a", "v1");
		await loadOrchestratorModes();
		await flush();
		expect(orchestratorModeFor("host-a")).toBe("v1");
		expect(saved()).toEqual({ "host-a": "v1" });
	});

	it("forgets a removed machine, even before the saved modes are read", async () => {
		storage.set("ao.orchestratorModes", JSON.stringify({ "host-a": "v2", "host-b": "v2" }));
		forgetOrchestratorMode("host-a");
		await flush();
		expect(orchestratorModeFor("host-a")).toBe("v1");
		expect(orchestratorModeFor("host-b")).toBe("v2");
		expect(saved()).toEqual({ "host-b": "v2" });
	});
});

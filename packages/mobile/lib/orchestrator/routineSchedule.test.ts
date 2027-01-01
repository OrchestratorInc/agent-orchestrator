import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudClient } from "../cloud/client";
import { cloudOrchestrators, machineOrchestrators } from "./backend";
import { routineScheduleText, sameTimeZone } from "./routineSchedule";

vi.mock("react-native", () => ({ Platform: { OS: "ios" }, AppState: { addEventListener: () => ({ remove() {} }) } }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "key" }));
vi.mock("../cloud/CloudProvider", () => ({ useCloud: vi.fn() }));
const api = vi.hoisted(() => ({ routines: vi.fn() }));
vi.mock("../api", () => ({ listProjectRoutines: api.routines, ApiError: class extends Error {} }));

describe("routineScheduleText", () => {
	it.each([
		["Every day at 3:30 am", "UTC", "Every day at 3:30 am (UTC)"],
		["Every day at 9:00 am", "Asia/Kolkata", "Every day at 9:00 am"],
		["Every day at 9:00 am", "Asia/Calcutta", "Every day at 9:00 am"],
		["Every day at 9:00 am (Europe/London)", "Europe/London", "Every day at 9:00 am (Europe/London)"],
		["Every day at 9:00 am (Asia/Kolkata)", "Asia/Kolkata", "Every day at 9:00 am"],
		["Every day at 9:00 am", "Mars/Base", "Every day at 9:00 am (Mars/Base)"],
		["Every day at 9:00 am (Asia/Kolkata)", undefined, "Every day at 9:00 am (Asia/Kolkata)"],
		["*/15 9-17 * * 1-5", undefined, "*/15 9-17 * * 1-5"],
	])("shows %j in %s as %j to someone in India", (scheduleText, timezone, want) => {
		expect(routineScheduleText({ scheduleText, timezone }, "Asia/Calcutta")).toBe(want);
	});

	it("knows one zone by its old and new names", () => {
		expect(sameTimeZone("Asia/Calcutta", "Asia/Kolkata")).toBe(true);
		expect(sameTimeZone("Asia/Calcutta", "Europe/Berlin")).toBe(false);
		expect(sameTimeZone("Africa/Casablanca", "Africa/Lagos")).toBe(false);
	});
});

describe("an orchestrator's routines", () => {
	afterEach(() => vi.restoreAllMocks());
	it("name their zone the same from a paired computer and from Cloud", async () => {
		vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone: "Asia/Calcutta" } as Intl.ResolvedDateTimeFormatOptions);
		const routine = { id: "r", name: "Standup", scheduleText: "Every day at 3:30 am", timezone: "UTC", paused: false };
		api.routines.mockResolvedValue([routine]);
		const client = { listProjectRoutines: vi.fn(async () => ({ routines: [routine] })) } as unknown as CloudClient;
		const shown = [{ id: "r", name: "Standup", scheduleText: "Every day at 3:30 am (UTC)", paused: false }];
		expect(await machineOrchestrators({} as never).listRoutines("p")).toEqual(shown);
		expect(await cloudOrchestrators({ client, orgId: "o", connections: [], features: [], scoped: vi.fn() }).listRoutines("p")).toEqual(shown);
	});
});

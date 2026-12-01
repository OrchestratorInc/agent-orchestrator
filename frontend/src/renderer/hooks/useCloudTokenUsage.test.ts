import { describe, expect, it } from "vitest";
import { cloudTokenUsageWindow } from "./useCloudTokenUsage";

describe("cloudTokenUsageWindow", () => {
	it("ends at the end of the current hour", () => {
		expect(cloudTokenUsageWindow(7, 0, new Date("2026-12-01T10:20:00Z"))).toEqual({
			since: "2026-11-24T11:00:00.000Z",
			until: "2026-12-01T11:00:00.000Z",
		});
	});

	it("keeps an hour boundary as the end", () => {
		expect(cloudTokenUsageWindow(1, 0, new Date("2026-12-01T10:00:00Z")).until).toBe("2026-12-01T10:00:00.000Z");
	});

	it("steps back a whole window per offset", () => {
		expect(cloudTokenUsageWindow(30, 1, new Date("2026-12-01T10:20:00Z"))).toEqual({
			since: "2026-10-02T11:00:00.000Z",
			until: "2026-11-01T11:00:00.000Z",
		});
	});
});

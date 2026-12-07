import { describe, expect, it } from "vitest";
import type { CloudCpTokenUsageHour } from "../lib/cloud-cp/types";
import { cloudReportHours, cloudTokenUsageWindow } from "./useCloudTokenUsage";

describe("cloudTokenUsageWindow", () => {
	it("reads a day more on each side of the report's window", () => {
		expect(cloudTokenUsageWindow(7, 0, new Date("2026-12-01T10:20:00Z"))).toEqual({
			since: "2026-11-23T11:00:00.000Z",
			until: "2026-12-02T11:00:00.000Z",
		});
	});

	it("keeps an hour boundary", () => {
		expect(cloudTokenUsageWindow(1, 0, new Date("2026-12-01T10:00:00Z"))).toEqual({
			since: "2026-11-29T10:00:00.000Z",
			until: "2026-12-02T10:00:00.000Z",
		});
	});

	it("steps back a whole window per offset", () => {
		expect(cloudTokenUsageWindow(30, 1, new Date("2026-12-01T10:20:00Z"))).toEqual({
			since: "2026-10-01T11:00:00.000Z",
			until: "2026-11-02T11:00:00.000Z",
		});
	});
});

describe("cloudReportHours", () => {
	const hour: CloudCpTokenUsageHour = {
		hour: "2026-12-03T10:00:00Z", orgId: "o-1", sessionId: "s-1", sessionTitle: "Fix the build", harness: "", projectId: "p-1",
		projectName: "web", accountId: "a-1", agent: "claude-code", upstream: "anthropic", model: "claude-opus-5-5", requests: 3,
		requestsWithoutUsage: 1, inputTokens: 10, outputTokens: 100, cacheCreationInputTokens: 1000, cacheReadInputTokens: 2000,
		reasoningTokens: 0, totalTokens: 3110,
	};

	it("hands the daemon each hour's session, model and counts, the account's agent when the session is gone", () => {
		expect(cloudReportHours([hour])).toEqual([{
			hour: "2026-12-03T10:00:00Z", sessionId: "s-1", sessionTitle: "Fix the build", harness: "claude-code", agent: "claude-code",
			projectId: "p-1", upstream: "anthropic", model: "claude-opus-5-5", requests: 3, inputTokens: 10, cacheCreationInputTokens: 1000,
			cacheReadInputTokens: 2000, outputTokens: 100,
		}]);
	});

	it("keeps each hour's agent apart from the session's agent now after a switch", () => {
		const switched = cloudReportHours([
			{ ...hour, harness: "codex" },
			{ ...hour, hour: "2026-12-03T11:00:00Z", harness: "codex", agent: "codex", upstream: "chatgpt", model: "gpt-5.5" },
		]);
		expect(switched.map(({ sessionId, harness, agent, model }) => ({ sessionId, harness, agent, model }))).toEqual([
			{ sessionId: "s-1", harness: "codex", agent: "claude-code", model: "claude-opus-5-5" },
			{ sessionId: "s-1", harness: "codex", agent: "codex", model: "gpt-5.5" },
		]);
	});
});

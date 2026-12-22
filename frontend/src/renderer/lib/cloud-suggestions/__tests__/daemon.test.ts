// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn() }));
vi.mock("../../api-client", () => ({ apiClient: api }));

import { fetchAgentRequests, reportRequestOutcome, reportState } from "../daemon";

beforeEach(() => {
	api.GET.mockReset();
	api.POST.mockReset();
	api.PUT.mockReset();
});

describe("daemon relay", () => {
	it("reads pending requests, dropping malformed ones", async () => {
		api.GET.mockResolvedValue({
			data: {
				requests: [
					{ id: "r1", sessionId: "o1", reason: "6 workers", workers: 6, requestedAt: "2026-12-04T12:00:00Z" },
					{ id: "r2", sessionId: "o2", reason: "long task", workers: 0, requestedAt: "2026-12-04T12:01:00Z" },
					{ id: "", sessionId: "o3", reason: "x", workers: 0, requestedAt: "2026-12-04T12:01:00Z" },
					{ id: "r4", sessionId: "o4", reason: "x", workers: 0, requestedAt: "not a time" },
				],
			},
			response: { status: 200 },
		});
		await expect(fetchAgentRequests()).resolves.toEqual([
			{ id: "r1", sessionId: "o1", reason: "6 workers", workers: 6, requestedAt: Date.parse("2026-12-04T12:00:00Z") },
			{ id: "r2", sessionId: "o2", reason: "long task", requestedAt: Date.parse("2026-12-04T12:01:00Z") },
		]);
		expect(api.GET).toHaveBeenCalledWith("/api/v1/desktop/cloud-suggestions/requests");
	});

	it("reads none from a daemon without the route, and fails on other errors", async () => {
		api.GET.mockResolvedValue({ data: undefined, response: { status: 404 } });
		await expect(fetchAgentRequests()).resolves.toEqual([]);
		api.GET.mockResolvedValue({ data: undefined, response: { status: 500 } });
		await expect(fetchAgentRequests()).rejects.toThrow();
	});

	it("reports outcomes and state, never throwing", async () => {
		api.POST.mockRejectedValue(new Error("down"));
		await expect(reportRequestOutcome("r1", "blocked", "snoozed")).resolves.toBeUndefined();
		expect(api.POST).toHaveBeenCalledWith("/api/v1/desktop/cloud-suggestions/requests/{requestId}/outcome", { params: { path: { requestId: "r1" } }, body: { outcome: "blocked", blockedBy: "snoozed" } });
		api.POST.mockResolvedValue({});
		await reportRequestOutcome("r2", "accepted");
		expect(api.POST).toHaveBeenLastCalledWith("/api/v1/desktop/cloud-suggestions/requests/{requestId}/outcome", { params: { path: { requestId: "r2" } }, body: { outcome: "accepted" } });
		api.PUT.mockRejectedValue(new Error("down"));
		const report = { signals: { runningLocalSessions: 0, signedIn: false, strained: false, strainMemory: false, strainBattery: false, strainDisk: false }, config: {} as never, sessions: [] };
		await expect(reportState(report)).resolves.toBeUndefined();
		expect(api.PUT).toHaveBeenCalledWith("/api/v1/desktop/cloud-suggestions/state", { body: report });
	});
});

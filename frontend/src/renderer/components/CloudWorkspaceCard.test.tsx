import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useCloudGate } from "../hooks/useCloudGate";
import { useCloudSession } from "../lib/cloud-session";
import { createCloudCpClient } from "../lib/cloud-cp/client";
import { describeLocalFolder } from "../lib/cloud-folder-upload";
import { cloudSessionEventsState, subscribeCloudSessionEvents } from "../lib/cloud-cp/session-events-hub";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("saved workspace compatibility", () => {
	it("offers local access independently of the old account", () => {
		const { result } = renderHook(() => ({ gate: useCloudGate(true), account: useCloudSession() }));
		expect(result.current.gate).toMatchObject({ localEnabled: true, cloudEnabled: false, loading: false });
		expect(result.current.account).toMatchObject({ configured: false, session: null });
	});

	it("rejects legacy project or repository requests before consulting credentials or transport", async () => {
		const fetchImpl = vi.fn();
		const getToken = vi.fn(async () => "fixture");
		vi.stubGlobal("fetch", fetchImpl);
		const client = createCloudCpClient({ baseUrl: "https://example.invalid", getToken, fetchImpl });
		await expect(client.listProjects("legacy")).rejects.toThrow(/unavailable/);
		await expect(client.listGitHubRepos()).rejects.toThrow(/unavailable/);
		const result = await describeLocalFolder("/local/example");
		expect(result.refusal?.code).toBe("local_only");
		expect(result.remote).toBe("");
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(getToken).not.toHaveBeenCalled();
	});

	it("never resumes a retired workspace event stream or schedules reconnection", () => {
		vi.useFakeTimers();
		const send = vi.fn();
		vi.stubGlobal("fetch", send);
		vi.stubGlobal("EventSource", send);
		vi.stubGlobal("WebSocket", send);
		const target = { baseUrl: "https://example.invalid", orgId: "legacy", sessionId: "old" };
		const unsubscribe = subscribeCloudSessionEvents(target, { live: true, onEvent: vi.fn() });
		vi.advanceTimersByTime(120_000);
		expect(cloudSessionEventsState(target)).toEqual({ open: false, live: undefined });
		expect(vi.getTimerCount()).toBe(0);
		expect(send).not.toHaveBeenCalled();
		unsubscribe();
	});
});

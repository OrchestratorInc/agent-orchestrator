import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "../types/workspace";
import { SEPARATE_PLACES } from "../lib/orchestrator-places";

const h = vi.hoisted(() => ({
	start: vi.fn(), ensureTwin: vi.fn(async () => "twin"), refetch: vi.fn(), enabled: true, held: "http://ao-requests.localhost:1" as string | undefined,
	billing: undefined as unknown, full: undefined as string | undefined, link: vi.fn(async () => undefined), links: [] as unknown[],
}));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
vi.mock("../lib/agent-cloud-workers", () => ({ startAgentWorker: h.start }));
vi.mock("../lib/api-client", () => ({ getApiBaseUrl: () => "http://127.0.0.1:1", heldRequestBaseUrl: () => h.held }));
vi.mock("../lib/cloud-session-create", () => ({ cloudDefaultInterfaceMode: () => "chat" }));
vi.mock("../lib/project-links", () => ({ linkProject: h.link }));
vi.mock("../lib/runs-on", () => ({ cloudFull: (data: unknown) => (data ? h.full : undefined) }));
vi.mock("./useCloudBilling", () => ({ useCloudBilling: () => ({ data: h.billing, refetch: h.refetch }) }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: {}, ready: true, baseUrl: "https://cp", userId: "me" }) }));
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org" } }) }));
vi.mock("./useCloudTwin", () => ({ useEnsureCloudTwin: () => h.ensureTwin, cloudPlaceOf: () => undefined }));
vi.mock("./useOrchestratorPlaces", () => ({ useProjectComputers: () => h.enabled, useLinkedProjects: () => h.links }));
vi.mock("./useProviderConnections", () => ({ useProviderConnections: () => ({ data: [] }) }));
vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: undefined }) }));
vi.mock("./useWorkspaceQuery", () => ({ seedCreatedFreestyleSession: vi.fn() }));

import { useAgentCloudWorkers } from "./useAgentCloudWorkers";

const project = { id: "ops", name: "Ops", path: "", sessions: [] } as unknown as WorkspaceSummary;
/** The daemon: what waits, and the results it was given. */
let waiting: { id: string; projectId: string; asked: boolean }[];
let results: [string, unknown][];
const reads: string[] = [];
const release: (() => void)[] = [];

beforeEach(() => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	waiting = [{ id: "r1", projectId: "ops", asked: true }];
	results = [];
	reads.length = release.length = 0;
	Object.assign(h, { enabled: true, held: "http://ao-requests.localhost:1", billing: undefined, full: undefined, links: [] });
	h.link.mockReset().mockResolvedValue(undefined);
	h.start.mockReset().mockResolvedValue({ sessionId: "s1" });
	h.ensureTwin.mockClear();
	h.refetch.mockReset();
	vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
		if (init?.method === "POST") {
			const id = url.split("/").at(-2)!;
			results.push([id, JSON.parse(String(init.body))]);
			waiting = waiting.filter((request) => request.id !== id);
			return new Response(null, { status: 204 });
		}
		reads.push(url);
		// Held open while nothing waits, as the daemon does.
		if (!waiting.length) await new Promise<void>((resolve) => release.push(resolve));
		return Response.json({ requests: waiting });
	}));
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
const show = () => renderHook(() => useAgentCloudWorkers([project], SEPARATE_PLACES));
const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("useAgentCloudWorkers", () => {
	it("starts what an agent asked for once, answers it, then waits at the daemon without polling", async () => {
		const view = show();
		await waitFor(() => expect(results).toEqual([["r1", { sessionId: "s1" }]]));
		await later(60_000);
		expect(h.start).toHaveBeenCalledTimes(1);
		expect(reads.length).toBeLessThanOrEqual(3);
		expect(reads[0]).toBe("http://ao-requests.localhost:1/api/v1/desktop/cloud-workers/requests?waitSeconds=25");
		view.unmount();
	});

	it("asks Cloud again, not the agent, while the outcome is not known", async () => {
		h.start.mockResolvedValueOnce(undefined);
		show();
		await later(2_000);
		expect(results).toEqual([]);
		expect(h.start).toHaveBeenCalledTimes(1);
		await later(6_000);
		expect(results).toEqual([["r1", { sessionId: "s1" }]]);
	});

	it("gives a project its place in Cloud only when Cloud was named, and reads a full plan again first", async () => {
		Object.assign(h, { billing: {}, full: "slots" });
		h.refetch.mockResolvedValue({ data: undefined });
		show();
		await waitFor(() => expect(h.start).toHaveBeenCalled());
		const deps = h.start.mock.calls[0][1];
		await expect(deps.place()).resolves.toBe("twin");
		await expect(deps.full()).resolves.toBeUndefined();
		waiting = [{ id: "r2", projectId: "ops", asked: false }];
		await later(3_000);
		release.splice(0).forEach((go) => go());
		await waitFor(() => expect(h.start).toHaveBeenCalledTimes(2));
		h.ensureTwin.mockClear();
		await expect(h.start.mock.calls[1][1].place()).resolves.toBeUndefined();
		expect(h.ensureTwin).not.toHaveBeenCalled();
	});

	it("links the project before its worker starts, once, and starts it all the same when that fails", async () => {
		const view = show();
		await waitFor(() => expect(h.start).toHaveBeenCalled());
		h.link.mockRejectedValueOnce(new Error("offline"));
		await expect(h.start.mock.calls[0][1].place()).resolves.toBe("twin");
		expect(h.link.mock.calls).toEqual([[{}, "https://cp", { projectId: "ops", cloudProjectId: "twin", orgId: "org", accountId: "me" }]]);
		view.unmount();
		h.links = [{ projectId: "ops", cloudProjectId: "twin", places: [] }];
		waiting = [{ id: "r2", projectId: "ops", asked: true }];
		show();
		await waitFor(() => expect(h.start).toHaveBeenCalledTimes(2));
		await h.start.mock.calls[1][1].place();
		expect(h.link).toHaveBeenCalledTimes(1);
	});

	it("reads now and then where nothing can be held open, and never while the feature is off", async () => {
		h.held = undefined;
		waiting = [];
		vi.stubGlobal("fetch", vi.fn(async (url: string) => { reads.push(url); return Response.json({ requests: [] }); }));
		const view = show();
		await later(11_000);
		expect(reads.length).toBe(3);
		expect(reads[0]).toContain("http://127.0.0.1:1/api/v1/desktop/cloud-workers/requests?waitSeconds=0");
		view.unmount();
		reads.length = 0;
		h.enabled = false;
		show();
		await later(11_000);
		expect(reads).toEqual([]);
	});
});

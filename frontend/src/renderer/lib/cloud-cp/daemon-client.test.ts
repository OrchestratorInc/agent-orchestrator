import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionWorkspaceFilesQueryOptions } from "../../hooks/useSessionWorkspaceFiles";
import { sessionWorkspaceTreeQueryOptions } from "../../hooks/useSessionWorkspaceTree";
import { settingsQueryKey } from "../../hooks/useSettings";
import { useUiStore } from "../../stores/ui-store";
import { baseUrlForHost, clientForSessionHost } from "../host-clients";
import { cloudHostId, sessionHostId, sessionUiKey } from "../hosts";
import { cloudWorkerStartingWait, forgetCloudWorkerStarting, recordCloudWorkspaceStartupEvent, resetCloudWorkerStartingForTests } from "../cloud-worker-starting";
import { freeCloudRefused, resetFreeCloudForTest } from "../cloud-free";
import { queryClient } from "../query-client";
import { appI18n } from "../../i18n";

const request = vi.fn();
const HOST = cloudHostId("org_1");
const TREE = "/api/v1/sessions/{sessionId}/workspace/tree" as const;
const tree = (reader?: "files") => clientForSessionHost(HOST, reader).GET(TREE, { params: { path: { sessionId: "ses_1" }, query: { path: "src" } } });
const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

beforeEach(async () => {
	await appI18n.changeLanguage("en");
	(window as unknown as { aoBridge: unknown }).aoBridge = { cloudCp: { request } };
	request.mockReset();
	queryClient.clear();
	queryClient.setQueryData(settingsQueryKey, { cloudControlPlaneUrl: "https://cp.test" });
	resetCloudWorkerStartingForTests();
	resetFreeCloudForTest();
	useUiStore.setState({ settingsModal: null, globalToasts: [] });
});

afterEach(() => { vi.useRealTimers(); });

describe("a Cloud organization as a session host", () => {
	it("names a Cloud session's host and keeps a local or remote one", () => {
		expect(sessionHostId({ cloud: { orgId: "org_1" } }, undefined)).toBe(HOST);
		expect(sessionHostId({}, "h_box")).toBe("h_box");
		expect(sessionHostId({}, undefined)).toBeUndefined();
	});

	it("keeps the saved panel state of Cloud sessions under their own id", () => {
		expect(sessionUiKey("ses_1", HOST)).toBe("ses_1");
		expect(sessionUiKey("ses_1", "h_box")).toBe("remote:h_box:ses_1");
	});

	it("sends a daemon read through the signed-in Cloud request", async () => {
		request.mockResolvedValue(answer(200, { sessionId: "ses_1", path: "src", entries: [], truncated: false }));
		const { data } = await tree();
		expect(data?.path).toBe("src");
		expect(request).toHaveBeenCalledWith(expect.objectContaining({
			baseUrl: "https://cp.test",
			method: "GET",
			path: "/api/cloud/v1/orgs/org_1/daemon/api/v1/sessions/ses_1/workspace/tree?path=src",
		}));
		expect(baseUrlForHost(HOST)).toBe("https://cp.test/api/cloud/v1/orgs/org_1/daemon");
	});

	it("keeps the method and body of a write", async () => {
		request.mockResolvedValue(answer(200, {}));
		await clientForSessionHost(HOST).PUT("/api/v1/sessions/{sessionId}/workspace/file", {
			params: { path: { sessionId: "ses_1" } },
			body: { path: "a.txt", content: "new", expectedFileFingerprint: "f1" },
		});
		const sent = request.mock.calls[0]![0] as { method: string; body: string };
		expect(sent.method).toBe("PUT");
		expect(JSON.parse(sent.body)).toEqual({ path: "a.txt", content: "new", expectedFileFingerprint: "f1" });
	});

	it("returns a paused session's refusal as the daemon's error, without waiting for a start", async () => {
		request.mockResolvedValue(answer(409, { error: "conflict", code: "SESSION_PAUSED", message: "This session is paused." }));
		const { error, response } = await tree();
		expect(response.status).toBe(409);
		expect(error).toMatchObject({ code: "SESSION_PAUSED", message: "This session is paused." });
		expect(cloudWorkerStartingWait("org_1", "ses_1")).toBe(false);
	});

	it("asks again for a pull request view still being prepared, a few times only", async () => {
		const preparing = answer(429, { error: "rate_limited", code: "WORKSPACE_VIEW_PREPARING", message: "Preparing." }, { "retry-after": "0" });
		request.mockResolvedValueOnce(preparing).mockResolvedValueOnce(answer(200, { path: "src", entries: [] }));
		expect((await tree()).data?.path).toBe("src");
		expect(request).toHaveBeenCalledTimes(2);

		request.mockReset().mockResolvedValue(preparing);
		expect((await tree()).response.status).toBe(429);
		expect(request).toHaveBeenCalledTimes(4);
	});

	it("tries Files on connect but waits for Retry-After once the worker says it is starting", async () => {
		vi.useFakeTimers();
		recordCloudWorkspaceStartupEvent("org_1", "ses_1", { type: "worker.connected", sessionId: "ses_1", sequence: 1, payload: {}, createdAt: new Date().toISOString() });
		request.mockResolvedValueOnce(answer(503, { error: "unavailable", code: "WORKER_STARTING", message: "Starting." }, { "retry-after": "5" }));
		request.mockResolvedValue(answer(200, { sessionId: "ses_1", path: "src", entries: [], truncated: false }));
		const background = tree();
		await vi.advanceTimersByTimeAsync(100);
		expect(request).not.toHaveBeenCalled();
		const files = tree("files");
		await vi.advanceTimersByTimeAsync(3_900);
		expect(request).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(2_000);
		expect((await files).data?.path).toBe("src");
		expect((await background).data?.path).toBe("src");
		expect(cloudWorkerStartingWait("org_1", "ses_1")).toBe(false);
	});

	it("does not accept a late tree or release other reads on a replacement worker", async () => {
		vi.useFakeTimers();
		const connect = (sequence: number) => recordCloudWorkspaceStartupEvent("org_1", "ses_1", { type: "worker.connected", sessionId: "ses_1", sequence, payload: {}, createdAt: new Date().toISOString() });
		const previous = Promise.withResolvers<ReturnType<typeof answer>>();
		const replacement = Promise.withResolvers<ReturnType<typeof answer>>();
		request.mockReturnValueOnce(previous.promise).mockReturnValueOnce(replacement.promise);
		connect(1);
		const files = tree("files");
		await vi.advanceTimersByTimeAsync(1);
		forgetCloudWorkerStarting("org_1", "ses_1");
		connect(2);
		previous.resolve(answer(200, { path: "old", entries: [] }));
		await vi.advanceTimersByTimeAsync(1);
		expect(cloudWorkerStartingWait("org_1", "ses_1")).toBe(true);
		replacement.resolve(answer(200, { path: "current", entries: [] }));
		expect((await files).data?.path).toBe("current");
		expect(cloudWorkerStartingWait("org_1", "ses_1")).toBe(false);
	});

	it("returns a retryable error after repeated worker replacements", async () => {
		for (let sequence = 1; sequence <= 4; sequence++) {
			request.mockImplementationOnce(() => {
				recordCloudWorkspaceStartupEvent("org_1", "ses_1", { type: "worker.connected", sessionId: "ses_1", sequence, payload: {}, createdAt: new Date().toISOString() });
				return Promise.resolve(answer(200, { path: "old", entries: [] }));
			});
		}
		request.mockResolvedValue(answer(200, { path: "current", entries: [] }));
		const result = await tree("files");
		expect(result.response.status).toBe(503);
		expect(result.error).toMatchObject({ code: "WORKER_UNAVAILABLE" });
		expect(request).toHaveBeenCalledTimes(4);
		expect((await tree("files")).data?.path).toBe("current");
	});

	it("keeps a read in flight across replayed connection events", async () => {
		vi.useFakeTimers();
		const connected = { type: "worker.connected", sessionId: "ses_1", sequence: 2, payload: {}, createdAt: new Date().toISOString() };
		recordCloudWorkspaceStartupEvent("org_1", "ses_1", connected);
		recordCloudWorkspaceStartupEvent("org_1", "ses_1", { ...connected, type: "agent.ready", sequence: 3 });
		const current = Promise.withResolvers<ReturnType<typeof answer>>();
		request.mockReturnValue(current.promise);
		const files = tree("files");
		await vi.advanceTimersByTimeAsync(1);
		recordCloudWorkspaceStartupEvent("org_1", "ses_1", { ...connected, sequence: 1 });
		recordCloudWorkspaceStartupEvent("org_1", "ses_1", connected);
		current.resolve(answer(200, { path: "current", entries: [] }));
		expect((await files).data?.path).toBe("current");
		expect(request).toHaveBeenCalledTimes(1);
		expect(cloudWorkerStartingWait("org_1", "ses_1")).toBe(false);
	});

	it.each([
		answer(200, { path: "old", entries: [] }),
		answer(409, { code: "SESSION_PAUSED" }),
		answer(402, { code: "PLAN_REQUIRED" }),
		answer(504, { code: "WORKER_TIMEOUT" }),
	])("drops a previous worker's %s even after the replacement is ready", async (late) => {
		vi.useFakeTimers();
		const previous = Promise.withResolvers<ReturnType<typeof answer>>();
		request.mockReturnValueOnce(previous.promise).mockResolvedValueOnce(answer(200, { path: "current", entries: [] }));
		const files = tree("files");
		await vi.advanceTimersByTimeAsync(1);
		const event = { sessionId: "ses_1", payload: {}, createdAt: new Date().toISOString() };
		recordCloudWorkspaceStartupEvent("org_1", "ses_1", { ...event, type: "worker.connected", sequence: 2 });
		recordCloudWorkspaceStartupEvent("org_1", "ses_1", { ...event, type: "agent.ready", sequence: 3 });
		previous.resolve(late);
		await vi.advanceTimersByTimeAsync(1);
		expect(cloudWorkerStartingWait("org_1", "ses_1")).toBe(false);
		expect((await files).data?.path).toBe("current");
		expect(request).toHaveBeenCalledTimes(2);
		expect(useUiStore.getState().globalToasts).toHaveLength(0);
	});

	it.each(["tree", "manifest"] as const)("retries only the Files %s that timed out without extending the connect wait", async (slow) => {
		vi.useFakeTimers();
		recordCloudWorkspaceStartupEvent("org_1", "ses_1", { type: "worker.connected", sessionId: "ses_1", sequence: 1, payload: {}, createdAt: new Date().toISOString() });
		const sibling = Promise.withResolvers<ReturnType<typeof answer>>();
		const responses = {
			tree: answer(200, { path: "src", entries: [] }),
			manifest: answer(200, { sessionId: "ses_1", files: [] }),
		};
		let attempts = 0;
		request.mockImplementation(async ({ path }: { path: string }) => {
			if (!path.includes(`/workspace/${slow}`)) return sibling.promise;
			if (++attempts === 1) return answer(504, { code: "WORKER_TIMEOUT" }, { "retry-after": "30" });
			return responses[slow];
		});
		const changes = clientForSessionHost(HOST, "files").GET("/api/v1/sessions/{sessionId}/workspace/manifest", { params: { path: { sessionId: "ses_1" } } });
		await vi.advanceTimersByTimeAsync(1);
		const files = tree("files");
		await vi.advanceTimersByTimeAsync(1);
		expect(cloudWorkerStartingWait("org_1", "ses_1")).toBe(true);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(cloudWorkerStartingWait("org_1", "ses_1")).toBe(false);
		expect(request).toHaveBeenCalledTimes(2);
		sibling.resolve(responses[slow === "tree" ? "manifest" : "tree"]);
		await vi.advanceTimersByTimeAsync(1);
		expect(cloudWorkerStartingWait("org_1", "ses_1")).toBe(false);
		expect((await changes).data?.sessionId).toBe("ses_1");
		expect((await files).data?.path).toBe("src");
		expect(request).toHaveBeenCalledTimes(3);
	});

	it("shares the manifest timeout policy when the summary starts the read first", async () => {
		vi.useFakeTimers();
		const slow = Promise.withResolvers<ReturnType<typeof answer>>();
		request.mockReturnValueOnce(slow.promise)
			.mockResolvedValueOnce(answer(200, { path: "", entries: [] }))
			.mockResolvedValueOnce(answer(200, { sessionId: "ses_1", files: [] }));
		const read = (reader?: "files") => queryClient.fetchQuery(sessionWorkspaceFilesQueryOptions("ses_1", undefined, HOST, reader));
		const summary = read();
		await vi.advanceTimersByTimeAsync(1);
		const files = read("files");
		await sessionWorkspaceTreeQueryOptions("ses_1", "", undefined, HOST).queryFn({});
		slow.resolve(answer(504, { code: "WORKER_TIMEOUT" }));
		await vi.advanceTimersByTimeAsync(1);
		expect(cloudWorkerStartingWait("org_1", "ses_1")).toBe(false);
		await vi.advanceTimersByTimeAsync(5_000);
		expect((await summary).sessionId).toBe("ses_1");
		expect(await files).toEqual(await summary);
		expect(request).toHaveBeenCalledTimes(3);
	});

	it("keeps a child directory timeout local without bypassing the connection wait", async () => {
		vi.useFakeTimers();
		recordCloudWorkspaceStartupEvent("org_1", "ses_1", { type: "worker.connected", sessionId: "ses_1", sequence: 1, payload: {}, createdAt: new Date().toISOString() });
		request.mockResolvedValueOnce(answer(200, { path: "", entries: [] }))
			.mockResolvedValueOnce(answer(504, { code: "WORKER_TIMEOUT" }))
			.mockResolvedValueOnce(answer(200, { path: "src", entries: [] }));
		const read = (dir: string) => sessionWorkspaceTreeQueryOptions("ses_1", dir, undefined, HOST).queryFn({});
		const child = read("src");
		await vi.advanceTimersByTimeAsync(1);
		expect(request).not.toHaveBeenCalled();
		await read("");
		await vi.advanceTimersByTimeAsync(1);
		expect(request).toHaveBeenCalledTimes(2);
		expect(cloudWorkerStartingWait("org_1", "ses_1")).toBe(false);
		await vi.advanceTimersByTimeAsync(5_000);
		expect((await child).path).toBe("src");
	});

	it("does not hold back a save, and sends nothing for a read dropped while waiting", async () => {
		vi.useFakeTimers();
		request.mockResolvedValue(answer(503, { error: "unavailable", code: "WORKER_STARTING", message: "Starting." }, { "retry-after": "5" }));
		const save = await clientForSessionHost(HOST).PUT("/api/v1/sessions/{sessionId}/workspace/file", {
			params: { path: { sessionId: "ses_1" } },
			body: { path: "a.txt", content: "new", expectedFileFingerprint: "f1" },
		});
		expect(save.error).toMatchObject({ code: "WORKER_STARTING" });
		const controller = new AbortController();
		const read = clientForSessionHost(HOST).GET(TREE, { params: { path: { sessionId: "ses_1" } }, signal: controller.signal });
		const dropped = expect(read).rejects.toThrow();
		controller.abort();
		await vi.advanceTimersByTimeAsync(10_000);
		await dropped;
		expect(request).toHaveBeenCalledTimes(1);
	});

	it.each([undefined, "files"] as const)("reports a worker that keeps timing out for reader %s", async (reader) => {
		vi.useFakeTimers();
		request.mockResolvedValue(answer(504, { error: "timeout", code: "WORKER_TIMEOUT", message: "Timed out." }));
		const read = tree(reader);
		await vi.advanceTimersByTimeAsync(60_000);
		expect((await read).error).toMatchObject({ code: "WORKER_TIMEOUT" });
		expect(request).toHaveBeenCalledTimes(4);
	});

	it("reports a plan refusal as the Cloud client does", async () => {
		request.mockResolvedValue(answer(402, { error: "payment_required", code: "PLAN_REQUIRED", message: "A plan is needed." }));
		await tree();
		expect(useUiStore.getState().globalToasts).toHaveLength(1);
	});

	it("ties a used free hour to the session the write named", async () => {
		request.mockResolvedValue(answer(402, { error: "payment_required", code: "FREE_CLOUD_USED", message: "Used." }));
		await tree();
		expect(freeCloudRefused("org_1", "ses_1")).toBe(true);
	});

	it.each([
		["a control plane without the route", 404, "404 page not found\n", "Not supported by this Orchestrator Cloud server yet."],
		["an empty answer", 502, "", "Cloud control plane request failed with status 502."],
	])("never reads %s as an empty workspace", async (_name, status, body, message) => {
		request.mockResolvedValue({ status, headers: { "content-type": "text/plain", "content-length": String(body.length) }, body });
		await expect(sessionWorkspaceFilesQueryOptions("ses_1", undefined, HOST).queryFn!({ signal: new AbortController().signal } as never)).rejects.toThrow(message);
	});

	it("is not connected until the control plane is known", () => {
		queryClient.setQueryData(settingsQueryKey, { cloudControlPlaneUrl: "" });
		expect(baseUrlForHost(HOST)).toBeUndefined();
		expect(() => clientForSessionHost(HOST)).toThrow(/not connected/);
	});
});

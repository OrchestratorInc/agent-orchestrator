// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock("./api-client", () => ({ apiClient: api }));

import { CloudCpError } from "./cloud-cp/errors";
import type { CloudCpSession } from "./cloud-cp/types";
import { cloudRelayUpdates, drainCloudRelay, movedSessionsToRelay, postCloudRelayUpdate, type MovedSession } from "./cloud-relay";
import type { WorkspaceSummary } from "../types/workspace";

const message = { id: "m1", sessionId: "app-7", orgId: "org-1", cloudSessionId: "cloud-9", text: "[from app-1] rerun the tests", queuedAt: "2026-12-18T10:00:00Z", attempts: 0 };

function daemon(movedTo: { orgId: string; sessionId: string } | undefined, messages = [message]) {
	api.POST.mockImplementation(async (path: string) => (path === "/api/v1/desktop/cloud-relay/claim" ? { data: { messages } } : { data: {} }));
	api.GET.mockResolvedValue({ data: { session: { id: "app-7", movedTo } }, response: { status: 200 } });
}

const outcomes = () => api.POST.mock.calls.filter(([path]) => path !== "/api/v1/desktop/cloud-relay/claim").map(([, init]) => [init.params.path.messageId, init.body.outcome]);

beforeEach(() => {
	api.GET.mockReset();
	api.POST.mockReset();
});

describe("outbound relay", () => {
	it("posts a message to the Cloud session its move recorded, under the message's idempotency key", async () => {
		daemon({ orgId: "org-1", sessionId: "cloud-9" });
		const sendSessionMessage = vi.fn().mockResolvedValue({});
		await drainCloudRelay({ sendSessionMessage });
		expect(sendSessionMessage).toHaveBeenCalledWith("org-1", "cloud-9", { text: "[from app-1] rerun the tests" }, { idempotencyKey: "ao-relay-m1" });
		expect(api.GET).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}", { params: { path: { sessionId: "app-7" } } });
		expect(outcomes()).toEqual([["m1", "delivered"]]);
	});

	it("refuses a Cloud session the move did not record, without posting", async () => {
		for (const movedTo of [{ orgId: "org-1", sessionId: "cloud-other" }, { orgId: "org-2", sessionId: "cloud-9" }, undefined]) {
			api.POST.mockReset();
			daemon(movedTo);
			const sendSessionMessage = vi.fn();
			await drainCloudRelay({ sendSessionMessage });
			expect(sendSessionMessage).not.toHaveBeenCalled();
			expect(outcomes()).toEqual([["m1", "refused"]]);
		}
	});

	it("offers a message again after a failure the control plane may recover from, and drops a permanent one", async () => {
		daemon({ orgId: "org-1", sessionId: "cloud-9" });
		await drainCloudRelay({ sendSessionMessage: vi.fn().mockRejectedValue(new CloudCpError("busy", { status: 503 })) });
		expect(outcomes()).toEqual([["m1", "failed"]]);
		api.POST.mockReset();
		daemon({ orgId: "org-1", sessionId: "cloud-9" });
		await drainCloudRelay({ sendSessionMessage: vi.fn().mockRejectedValue(new CloudCpError("gone", { status: 404 })) });
		expect(outcomes()).toEqual([["m1", "refused"]]);
	});

	it("posts nothing when the daemon has no relay", async () => {
		api.POST.mockResolvedValue({ data: undefined, response: { status: 404 } });
		const sendSessionMessage = vi.fn();
		await drainCloudRelay({ sendSessionMessage });
		expect(sendSessionMessage).not.toHaveBeenCalled();
		expect(api.POST).toHaveBeenCalledTimes(1);
	});
});

function cloudSession(overrides: Partial<CloudCpSession>): CloudCpSession {
	return { id: "cloud-9", orgId: "org-1", activityState: "active", isTerminated: false, prs: [], updatedAt: "2026-12-18T10:00:00Z", ...overrides } as CloudCpSession;
}

describe("coordination back to the orchestrator", () => {
	const moved: MovedSession[] = [{ sessionId: "app-7", orgId: "org-1", cloudSessionId: "cloud-9" }];

	it("records a Cloud copy on first sight, then tells each change once", () => {
		const first = cloudRelayUpdates(new Map(), moved, [cloudSession({})]);
		expect(first.updates).toEqual([]);
		const ended = cloudRelayUpdates(first.next, moved, [cloudSession({ activityState: "idle", updatedAt: "t2" })]);
		expect(ended.updates).toEqual([{ sessionId: "app-7", cloudSessionId: "cloud-9", kind: "turn_ended", key: "t2" }]);
		expect(cloudRelayUpdates(ended.next, moved, [cloudSession({ activityState: "idle", updatedAt: "t2" })]).updates).toEqual([]);
	});

	it("tells a question, an error and a new pull request", () => {
		const start = cloudRelayUpdates(new Map(), moved, [cloudSession({})]).next;
		expect(cloudRelayUpdates(start, moved, [cloudSession({ activityState: "waiting_input", updatedAt: "t3" })]).updates)
			.toEqual([{ sessionId: "app-7", cloudSessionId: "cloud-9", kind: "needs_input", key: "t3" }]);
		expect(cloudRelayUpdates(start, moved, [cloudSession({ activityState: "exited", runtimeError: "missing ~/ops/backup.sh", updatedAt: "t4" })]).updates)
			.toEqual([{ sessionId: "app-7", cloudSessionId: "cloud-9", kind: "errored", key: "t4", detail: "missing ~/ops/backup.sh" }]);
		expect(cloudRelayUpdates(start, moved, [cloudSession({ activityState: "exited", updatedAt: "t5" })]).updates).toEqual([]);
		const pr = "https://github.com/acme/app/pull/12";
		expect(cloudRelayUpdates(start, moved, [cloudSession({ prs: [{ url: pr } as CloudCpSession["prs"][number]] })]).updates)
			.toEqual([{ sessionId: "app-7", cloudSessionId: "cloud-9", kind: "pr_opened", key: pr, prUrl: pr }]);
	});

	it("ignores Cloud sessions in another organization and archived ones", () => {
		const start = cloudRelayUpdates(new Map(), moved, [cloudSession({})]).next;
		expect(cloudRelayUpdates(start, moved, [cloudSession({ orgId: "org-2", activityState: "idle" })]).updates).toEqual([]);
		expect(cloudRelayUpdates(start, moved, [cloudSession({ isTerminated: true, activityState: "idle" })]).updates).toEqual([]);
	});

	it("watches only moved workers of local projects with a live orchestrator", () => {
		const session = (id: string, extra: object) => ({ id, updatedAt: "", ...extra });
		const workspaces = [
			{ id: "app", name: "app", sessions: [session("app-1", { kind: "orchestrator" }), session("app-7", { kind: "worker", isTerminated: true, movedTo: { orgId: "org-1", sessionId: "cloud-9" } })] },
			{ id: "lib", name: "lib", sessions: [session("lib-1", { kind: "orchestrator", isTerminated: true }), session("lib-2", { kind: "worker", isTerminated: true, movedTo: { orgId: "org-1", sessionId: "cloud-3" } })] },
			{ id: "remote", hostId: "h1", name: "remote", sessions: [session("r-1", { kind: "orchestrator" }), session("r-2", { kind: "worker", movedTo: { orgId: "org-1", sessionId: "cloud-4" } })] },
		] as unknown as WorkspaceSummary[];
		expect(movedSessionsToRelay(workspaces)).toEqual([{ sessionId: "app-7", orgId: "org-1", cloudSessionId: "cloud-9" }]);
	});

	it("posts an update to the daemon, never throwing", async () => {
		api.POST.mockRejectedValue(new Error("down"));
		const update = { sessionId: "app-7", cloudSessionId: "cloud-9", kind: "turn_ended" as const, key: "t2" };
		await expect(postCloudRelayUpdate(update)).resolves.toBeUndefined();
		expect(api.POST).toHaveBeenCalledWith("/api/v1/desktop/cloud-relay/updates", { body: update });
	});
});

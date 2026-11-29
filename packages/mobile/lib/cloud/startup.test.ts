import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { queuedConversationMessages } from "../chat/timelineModel";
import { startupVisible, stepStatus } from "../session/sessionStartup";
import { vi } from "vitest";
import { cloudStartupIndex, cloudStartupView, retryCloudStartup } from "./startup";
import type { CloudSession } from "./types";

const session = (overrides: Partial<CloudSession> = {}): CloudSession => ({
	id: "s1", orgId: "o", projectId: "p", kind: "worker", harness: "codex", displayName: "Task", branch: "ao/task",
	mode: "trusted", interfaceMode: "chat", activityState: "active", status: "working", runtimeConnected: false,
	isTerminated: false, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
	desiredState: "running", observedState: "provisioning", ...overrides,
});

type Turn = { id: string; state: "queued" | "running" | "completed" | "failed" | "cancelled" };
const turns = (...list: Turn[]) => ({ turns: list }) as never;
const statuses = (view: ReturnType<typeof cloudStartupView>) => view?.steps.map((step) => stepStatus(step, view.failed));

describe("cloud startup checklist", () => {
	it("walks the sandbox, the worker and the agent as the desktop's startup does", () => {
		expect(cloudStartupIndex(session({ observedState: "requested" }))).toBe(0);
		expect(cloudStartupIndex(session({ observedState: "provisioning" }))).toBe(0);
		expect(cloudStartupIndex(session({ observedState: "bootstrapping" }))).toBe(1);
		expect(cloudStartupIndex(session({ observedState: "bootstrapping", runtimeConnected: true }))).toBe(2);
		expect(cloudStartupIndex(session({ observedState: "running", runtimeConnected: true }))).toBe(3);
	});

	it("is the local checklist, in cloud words, while a new session starts", () => {
		const view = cloudStartupView(session({ observedState: "bootstrapping" }), turns());
		expect(statuses(view)).toEqual(["done", "running", "pending"]);
		expect(view).toMatchObject({ failed: false, agentName: "Codex", branch: "ao/task", labels: { worktree: "Create the workspace", setup: "Connect to the worker" } });
		expect(startupVisible(view, turns())).toBe(true);
	});

	it("holds the agent step until the opening brief is picked up, then hands off", () => {
		const up = session({ observedState: "running", runtimeConnected: true });
		const queued = cloudStartupView(up, turns({ id: "t1", state: "queued" }));
		expect(statuses(queued)).toEqual(["done", "done", "running"]);
		expect(queued?.openingTurnId).toBe("t1");
		expect(cloudStartupView(up, turns({ id: "t1", state: "running" }))).toBeUndefined();
		expect(cloudStartupView(up, turns())).toBeUndefined();
	});

	it("leaves a session that has already worked to its banners when it wakes or reconnects", () => {
		expect(cloudStartupView(session({ observedState: "bootstrapping" }), turns({ id: "t1", state: "completed" }))).toBeUndefined();
		expect(cloudStartupView(session({ desiredState: "paused", observedState: "stopped" }), turns())).toBeUndefined();
		expect(cloudStartupView(session({ observedState: "stopped" }), turns())).toBeUndefined();
		expect(cloudStartupView(session({ isTerminated: true }), turns())).toBeUndefined();
		// Read newest first, a long chat's loaded page may hold only a queued
		// message; the older history it lacks means the session has worked.
		const reconnecting = session({ observedState: "running", runtimeConnected: true });
		expect(cloudStartupView(reconnecting, { turns: [{ id: "t9", state: "queued" }], hasMoreBefore: true } as never)).toBeUndefined();
	});

	it("reports a failed start on the step that failed, with the reason", () => {
		const failed = cloudStartupView(session({
			observedState: "running", runtimeConnected: true,
			startupError: { code: "repository_checkout_failed", at: "2026-11-01T00:01:00Z", message: "Couldn't check out the repository.", detail: "fatal: not found" },
		}), turns({ id: "t1", state: "queued" }));
		expect(failed).toMatchObject({ failed: true, error: "Couldn't check out the repository.\nfatal: not found" });
		expect(statuses(failed)).toEqual(["done", "done", "failed"]);
		expect(startupVisible(failed, turns({ id: "t1", state: "queued" }))).toBe(true);
	});
});

describe("a failed cloud start's step", () => {
	// Seen in production: a session AO could not create the workspace for
	// showed "Create the workspace" done and "Connect to the worker" failed,
	// under "AO couldn't create this session's workspace".
	it.each(["workspace_create_failed", "workspace_build_failed", "capacity_unavailable", "provider_unavailable", "workspace_not_ready"])(
		"puts %s on the workspace step", (code) => {
			const parked = cloudStartupView(session({
				observedState: "terminated", runtimeState: "terminated",
				startupError: { code, at: "2026-11-01T00:10:00Z", message: "AO couldn't create this session's workspace (the sandbox provider timed out). Try again shortly." },
			} as Partial<CloudSession>), turns({ id: "t1", state: "queued" }));
			expect(statuses(parked)).toEqual(["failed", "pending", "pending"]);
			expect(parked?.branch).toBeUndefined();
		},
	);

	it("puts a worker that never started on the worker step", () => {
		const parked = cloudStartupView(session({
			observedState: "terminated", runtimeState: "terminated",
			startupError: { code: "worker_never_started", at: "2026-11-01T00:10:00Z", message: "The session's worker never started." },
		} as Partial<CloudSession>), turns({ id: "t1", state: "queued" }));
		expect(statuses(parked)).toEqual(["done", "failed", "pending"]);
	});
});

describe("a starting cloud session's opening brief", () => {
	// Seen on the Pixel: the brief sat in the timeline as sent and again in the
	// composer's queue, because only the timeline was told which turn it was.
	it("reads as sent, so the composer does not also list it as queued", () => {
		const up = session({ observedState: "running", runtimeConnected: true });
		const snapshot = {
			turns: [{ id: "t1", state: "queued" }],
			items: [{ kind: "message", id: "m1", role: "user", origin: "human", turnId: "t1", text: "Open a PR", sequence: 1, revision: 1 }],
		} as never;
		const view = cloudStartupView(up, snapshot);
		expect(queuedConversationMessages(snapshot)).toHaveLength(1);
		expect(queuedConversationMessages(snapshot, view?.openingTurnId)).toEqual([]);
		const screen = readFileSync(new URL("./CloudSessionScreen.tsx", import.meta.url), "utf8");
		expect(screen).toMatch(/<ChatComposer[\s\S]*?openingTurnId=\{startup\?\.openingTurnId\}[\s\S]*?\/>/);
	});
});


describe("Retry start", () => {
	it("re-arms the start, and never does nothing: a missing organization or a session still stopped is an error", async () => {
		const restarted = session({ observedState: "provisioning" });
		const retryStartup = vi.fn().mockResolvedValue({ session: restarted });
		await expect(retryCloudStartup({ retryStartup }, "o", "s1")).resolves.toBe(restarted);
		expect(retryStartup).toHaveBeenCalledWith("o", "s1");

		await expect(retryCloudStartup({ retryStartup }, undefined, "s1")).rejects.toThrow("organization");
		expect(retryStartup).toHaveBeenCalledTimes(1);

		const stillParked = session({
			observedState: "terminated", runtimeState: "terminated",
			startupError: { code: "workspace_create_failed", at: "2026-11-01T00:10:00Z", message: "AO couldn't create this session's workspace." },
		} as Partial<CloudSession>);
		await expect(retryCloudStartup({ retryStartup: vi.fn().mockResolvedValue({ session: stillParked }) }, "o", "s1")).rejects.toMatchObject({ name: "RetryStillStoppedError", session: stillParked });
	});
});

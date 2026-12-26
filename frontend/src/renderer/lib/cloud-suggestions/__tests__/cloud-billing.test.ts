// @vitest-environment node
import { describe, expect, it } from "vitest";
import { CLOUD_PROJECT_KIND, type WorkspaceSession, type WorkspaceSummary } from "../../../types/workspace";
import type { CloudCpBillingSummary } from "../../cloud-cp/types";
import { cloudBillingReport } from "../cloud-billing";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const READ_AT = NOW - 60_000;
const usage = {
	windowUsedMinutes: 30, windowLimitMinutes: 600, windowHours: 5, weeklyUsedMinutes: 90, weeklyLimitMinutes: 3000,
	manualResetsAllowed: 0, manualResetsUsed: 0, activeOrchestrators: 0, activeWorkers: 1, runningOrchestrators: 0, runningWorkers: 1,
};
const billing: CloudCpBillingSummary = { enabled: true, exempt: false, billingMode: "self_serve", plan: "pro", entitled: true, usage, plans: [] };

function cloudWorker(id: string, change: Partial<WorkspaceSession> = {}, cloud: Partial<NonNullable<WorkspaceSession["cloud"]>> = {}): WorkspaceSession {
	return {
		id, title: `Task ${id}`, provider: "codex", kind: "worker", updatedAt: "2026-12-04T09:00:00Z", activity: { state: "idle", lastActivityAt: "" },
		cloud: { orgId: "org-1", createdByUserId: "me", observedState: "running", ...cloud }, ...change,
	} as WorkspaceSession;
}

function report(change: Partial<Parameters<typeof cloudBillingReport>[0]> = {}) {
	return cloudBillingReport({ signedIn: true, selfServeBilling: true, billing, readAt: READ_AT, now: NOW, me: "me", workspaces: [], ...change });
}

describe("the Cloud plan for ao budget", () => {
	it("sends what was read, when it was read, and no prices", () => {
		expect(report()).toEqual({
			readAt: "2026-12-04T11:59:00.000Z",
			summary: { enabled: true, exempt: false, billingMode: "self_serve", plan: "pro", entitled: true, usage, credits: undefined, freeCloud: undefined },
		});
	});

	it("sends nothing it does not know", () => {
		expect(report({ signedIn: false })).toBeUndefined();
		expect(report({ selfServeBilling: undefined })).toBeUndefined();
		expect(report({ billing: undefined })).toBeUndefined();
		expect(report({ readAt: 0 })).toBeUndefined();
	});

	it("says an organization without plans is not billed", () => {
		expect(report({ selfServeBilling: false, billing: undefined, readAt: 0 })).toEqual({ readAt: "2026-12-04T12:00:00.000Z", summary: { enabled: false } });
	});

	it("lists only the person's own idle workers whose machine runs", () => {
		const project = (id: string, sessions: WorkspaceSession[], kind?: string) => ({ id, name: id, path: "", kind, sessions }) as WorkspaceSummary;
		const workspaces = [
			project("local", [cloudWorker("local")]),
			project("cloud", [
				cloudWorker("idle"),
				cloudWorker("working", { activity: { state: "active", lastActivityAt: "" } }),
				cloudWorker("ended", { isTerminated: true }),
				cloudWorker("orchestrator", { kind: "orchestrator" }),
				cloudWorker("paused", {}, { observedState: "paused" }),
				cloudWorker("theirs", {}, { createdByUserId: "you" }),
				cloudWorker("undated", { updatedAt: "" }),
			], CLOUD_PROJECT_KIND),
		];
		expect(report({ workspaces })).toMatchObject({
			machinesRead: true,
			machines: [{ sessionId: "idle", title: "Task idle", harness: "codex", idleSince: "2026-12-04T09:00:00.000Z" }],
		});
		// Whose workers they are, or whether there are any, is not known yet.
		expect(report({ workspaces, me: undefined })?.machinesRead).toBeUndefined();
		expect(report({ workspaces: [workspaces[0]] })?.machinesRead).toBeUndefined();
	});
});

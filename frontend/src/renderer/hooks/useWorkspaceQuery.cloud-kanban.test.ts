import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn().mockResolvedValue(undefined) }));

import type { CloudCpSession } from "../lib/cloud-cp/types";
import { toKanbanColumn } from "../types/workspace";
import { toCloudWorkspace, toCloudWorkspaceSession } from "./useWorkspaceQuery";

const cloudSession = (over: Partial<CloudCpSession> = {}): CloudCpSession => ({
	id: "s-1",
	orgId: "org-1",
	projectId: "p-1",
	kind: "worker",
	harness: "claude-code",
	displayName: "One",
	branch: "",
	mode: "trusted",
	interfaceMode: "tui",
	deniedCommands: [],
	activityState: "active",
	status: "working",
	runtimeConnected: true,
	isTerminated: false,
	prs: [],
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-01T00:00:00Z",
	...over,
});

const map = (session: CloudCpSession) => toCloudWorkspaceSession(session, { id: "p-1", displayName: "Project" }, "org-1");

describe("cloud session Kanban placement", () => {
	it("places the session in the lane and with the phrase the control plane derived", () => {
		// Working on a PR that waits for a person's review: the status alone
		// would put it in Building, the control plane's lane keeps it In review.
		const mapped = map(cloudSession({ kanbanColumn: "needs_review", displayStatus: "Needs human review" }));
		expect(mapped).toMatchObject({ kanbanColumn: "needs_review", displayStatus: "Needs human review" });
		expect(toKanbanColumn(mapped.kanbanColumn, mapped.status)).toBe("needs_review");
	});

	it("falls back to the status lane when the control plane sends none", () => {
		const mapped = map(cloudSession());
		expect(mapped.kanbanColumn).toBeUndefined();
		expect(mapped.displayStatus).toBeUndefined();
		expect(toKanbanColumn(mapped.kanbanColumn, mapped.status)).toBe("building");
	});

	it("ignores a lane this client does not know", () => {
		const mapped = map(cloudSession({ kanbanColumn: "shipping", displayStatus: "Shipping" }));
		expect(mapped.kanbanColumn).toBeUndefined();
		expect(toKanbanColumn(mapped.kanbanColumn, mapped.status)).toBe("building");
	});
});

describe("a Cloud project in Orchestrator V2", () => {
	it("marks only the orchestrator's session, and only in V2", () => {
		const rows = [cloudSession({ id: "orch", kind: "orchestrator" }), cloudSession()];
		const marks = (orchestratorMode: "v1" | "v2") =>
			toCloudWorkspace({ id: "p-1", displayName: "Project", orchestratorMode } as never, rows, "org-1").sessions.map((session) => session.cloud?.orchestratorV2);
		expect(marks("v2")).toEqual([true, undefined]);
		expect(marks("v1")).toEqual([undefined, undefined]);
	});

	it("marks it also when the session is read on its own, as an open chat does", () => {
		const mark = (kind: "orchestrator" | "worker", orchestratorMode?: "v1" | "v2") =>
			toCloudWorkspaceSession(cloudSession({ kind }), { id: "p-1", displayName: "Project", orchestratorMode }, "org-1").cloud?.orchestratorV2;
		expect(mark("orchestrator", "v2")).toBe(true);
		expect(mark("worker", "v2")).toBeUndefined();
		expect(mark("orchestrator", "v1")).toBeUndefined();
		expect(mark("orchestrator")).toBeUndefined();
	});
});

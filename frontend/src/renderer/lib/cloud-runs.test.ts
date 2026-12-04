import { describe, expect, it } from "vitest";
import type { CloudCpSession } from "./cloud-cp/types";
import { cloudRunFixture as cloudRun } from "../test/cloud-run-fixtures";
import type { WorkspaceSession } from "../types/workspace";
import { toCloudWorkspaceSession } from "../hooks/useWorkspaceQuery";
import {
	canCancelCloudRun,
	canRetryCloudRun,
	CLOUD_RUN_POLL_MS,
	cloudRunIndicator,
	cloudRunPollInterval,
	cloudRunProgress,
	groupRunSessions,
} from "./cloud-runs";

function session(id: string, createdAt: string, run?: { id: string; itemKey: string }): WorkspaceSession {
	return {
		id,
		workspaceId: "p-1",
		workspaceName: "api",
		title: id,
		provider: "claude-code",
		kind: "worker",
		status: "working",
		createdAt,
		updatedAt: createdAt,
		prs: [],
		cloud: { orgId: "org-1", ...(run ? { run } : {}) },
	};
}

describe("groupRunSessions", () => {
	const own = session("own", "2026-12-05T09:00:00Z");
	const b = session("b", "2026-12-05T10:05:00Z", { id: "run-1", itemKey: "services/b" });
	const a = session("a", "2026-12-05T10:01:00Z", { id: "run-1", itemKey: "services/a" });
	const other = session("x", "2026-12-05T11:00:00Z", { id: "run-2", itemKey: "docs" });

	it("leaves every session in the project's own list while runs are not offered", () => {
		expect(groupRunSessions([b, own, a, other], false)).toEqual({ groups: [], rest: [b, own, a, other] });
	});

	it("puts each run's sessions under one group, in the order the run started them", () => {
		const { groups, rest } = groupRunSessions([b, own, other, a], true);
		expect(rest).toEqual([own]);
		expect(groups).toEqual([
			{ runId: "run-1", sessions: [a, b] },
			{ runId: "run-2", sessions: [other] },
		]);
	});
});

describe("run progress and actions", () => {
	it("counts finished items of all of them", () => {
		expect(cloudRunProgress(cloudRun())).toEqual({ done: 1, total: 3 });
		expect(cloudRunProgress(cloudRun({ counts: { pending: 0, running: 0, succeeded: 1, failed: 1, canceled: 1, skipped: 0 } }))).toEqual({ done: 3, total: 3 });
	});

	it("offers Retry failed only when something failed or never started, and not out of budget", () => {
		expect(canRetryCloudRun(cloudRun())).toBe(false);
		expect(canRetryCloudRun(cloudRun({ status: "completed_with_failures", counts: { pending: 0, running: 0, succeeded: 2, failed: 1, canceled: 0, skipped: 0 } }))).toBe(true);
		expect(canRetryCloudRun(cloudRun({ status: "budget_exhausted", counts: { pending: 0, running: 0, succeeded: 1, failed: 0, canceled: 0, skipped: 2 } }))).toBe(false);
	});

	it("offers Cancel only while the run goes", () => {
		expect(canCancelCloudRun(cloudRun({ status: "queued" }))).toBe(true);
		expect(canCancelCloudRun(cloudRun({ status: "running" }))).toBe(true);
		expect(canCancelCloudRun(cloudRun({ status: "completed" }))).toBe(false);
		expect(canCancelCloudRun(cloudRun({ status: "canceled" }))).toBe(false);
	});

	it("shows one glyph: working while it goes, attention after failures, a dot otherwise", () => {
		expect(cloudRunIndicator(undefined)).toBe("idle");
		expect(cloudRunIndicator(cloudRun({ status: "queued" }))).toBe("working");
		expect(cloudRunIndicator(cloudRun({ status: "completed" }))).toBe("idle");
		expect(cloudRunIndicator(cloudRun({ status: "canceled" }))).toBe("idle");
		expect(cloudRunIndicator(cloudRun({ status: "failed" }))).toBe("attention");
		expect(cloudRunIndicator(cloudRun({ status: "completed_with_failures" }))).toBe("attention");
		expect(cloudRunIndicator(cloudRun({ status: "budget_exhausted" }))).toBe("attention");
	});

	it("polls while the run goes and stops once it is done", () => {
		expect(cloudRunPollInterval(undefined)).toBe(CLOUD_RUN_POLL_MS);
		expect(cloudRunPollInterval(cloudRun({ status: "running" }))).toBe(CLOUD_RUN_POLL_MS);
		expect(cloudRunPollInterval(cloudRun({ status: "completed" }))).toBe(false);
	});
});

describe("toCloudWorkspaceSession run", () => {
	const base: CloudCpSession = {
		id: "s-1",
		orgId: "org-1",
		projectId: "p-1",
		kind: "worker",
		harness: "claude-code",
		displayName: "services/a",
		branch: "ao/s-1",
		mode: "trusted",
		interfaceMode: "chat",
		deniedCommands: [],
		activityState: "active",
		status: "working",
		runtimeConnected: true,
		isTerminated: false,
		prs: [],
		createdAt: "2026-12-05T10:00:00Z",
		updatedAt: "2026-12-05T10:00:00Z",
	};

	it("carries the run and item a session was started for", () => {
		const mapped = toCloudWorkspaceSession({ ...base, run: { id: "run-1", itemKey: "services/a" } }, { id: "p-1", displayName: "api" }, "org-1");
		expect(mapped.cloud?.run).toEqual({ id: "run-1", itemKey: "services/a" });
	});

	it("leaves it out for a session no run started", () => {
		const mapped = toCloudWorkspaceSession(base, { id: "p-1", displayName: "api" }, "org-1");
		expect(mapped.cloud).not.toHaveProperty("run");
	});
});

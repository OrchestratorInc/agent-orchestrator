import type { CloudCpRun } from "../lib/cloud-cp/types";

/** A cloud run of three items: one done, one running, one waiting for a slot. */
export function cloudRunFixture(overrides: Partial<CloudCpRun> = {}): CloudCpRun {
	return {
		id: "run-1",
		recipe: "upgrade-lib",
		projectId: "p-1",
		status: "running",
		kind: "worker",
		harness: "claude-code",
		maxParallel: 2,
		budgetMinutes: 60,
		minutesUsed: 42,
		estimateMinutes: 45,
		openPr: true,
		counts: { pending: 1, running: 1, succeeded: 1, failed: 0, canceled: 0, skipped: 0 },
		items: [
			{ key: "services/a", status: "succeeded", minutesUsed: 20 },
			{ key: "services/b", status: "running", minutesUsed: 22 },
			{ key: "services/c", status: "pending", minutesUsed: 0 },
		],
		createdAt: "2026-12-05T10:00:00Z",
		updatedAt: "2026-12-05T10:20:00Z",
		...overrides,
	};
}

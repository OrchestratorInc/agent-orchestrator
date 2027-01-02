// @vitest-environment node
import { describe, expect, test } from "vitest";
import type { OrchestratorChildView } from "../hooks/useOrchestratorChildren";
import type { PullRequestFacts } from "../types/workspace";
import {
	classifyWorker,
	compactElapsed,
	groupWorkers,
	isWaitingForCapacity,
	NO_WORKER_FILTERS,
	workerFiltersActive,
	workerMatches,
	workerRepositories,
} from "./worker-groups";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const pr = (overrides: Partial<PullRequestFacts> = {}): PullRequestFacts => ({
	url: "https://github.com/acme/app/pull/1",
	number: 1,
	state: "open",
	ci: "passing",
	review: "none",
	mergeability: "mergeable",
	reviewComments: false,
	updatedAt: minutesAgo(1),
	...overrides,
});

const worker = (overrides: Partial<OrchestratorChildView> = {}): OrchestratorChildView => ({
	id: "w-1",
	title: "fix-ci",
	provider: "claude-code",
	status: "idle",
	activity: { state: "idle", lastActivityAt: "" },
	isTerminated: false,
	updatedAt: minutesAgo(5),
	prs: [],
	branch: "ao/w-1",
	...overrides,
});

describe("classifyWorker", () => {
	test("labels a worker queued for cloud capacity instead of an unknown status", () => {
		const queued = worker({
			status: "unknown",
			activity: { state: "unknown", lastActivityAt: "" },
			startupError: { code: "capacity_unavailable", message: "Waiting for capacity", at: minutesAgo(9) },
			runtimeState: "provisioning",
		});
		expect(isWaitingForCapacity(queued)).toBe(true);
		expect(classifyWorker(queued)).toMatchObject({ group: "needs_you", glyph: "capacity", reason: { kind: "capacity" }, since: minutesAgo(9) });
	});

	test("a capacity wait AO gave up on is a failed start, not a wait", () => {
		const gaveUp = worker({ startupError: { code: "capacity_unavailable", message: "", at: minutesAgo(30) }, runtimeState: "terminated" });
		expect(isWaitingForCapacity(gaveUp)).toBe(false);
		expect(classifyWorker(gaveUp)).toMatchObject({ group: "needs_you", glyph: "attention", reason: { kind: "startup_failed" } });
	});

	test("questions and blocked prompts need the user", () => {
		expect(classifyWorker(worker({ status: "needs_input" }))).toMatchObject({ group: "needs_you", glyph: "input", reason: { kind: "question" } });
		expect(classifyWorker(worker({ activity: { state: "blocked", lastActivityAt: "" } }))).toMatchObject({ reason: { kind: "blocked" } });
	});

	test("failing CI names the failing checks", () => {
		const failing = worker({
			status: "ci_failed",
			prs: [pr({ ci: "failing", failingChecks: [{ name: "typecheck", status: "failed", conclusion: "failure" }, { name: "e2e", status: "failed", conclusion: "failure" }] })],
		});
		expect(classifyWorker(failing)).toMatchObject({ group: "needs_you", glyph: "attention", reason: { kind: "ci_failing", checks: ["typecheck", "e2e"] } });
	});

	test("changes requested and merge conflicts need the user", () => {
		expect(classifyWorker(worker({ status: "pr_open", prs: [pr({ review: "changes_requested" })] })).reason).toEqual({ kind: "changes_requested" });
		expect(classifyWorker(worker({ status: "pr_open", prs: [pr({ mergeability: "conflicting" })] })).reason).toEqual({ kind: "conflicts" });
	});

	test("a working agent wins over its PR state, as in the sidebar", () => {
		const working = worker({ status: "working", activity: { state: "active", lastActivityAt: "" }, prs: [pr({ ci: "failing" })] });
		expect(classifyWorker(working)).toMatchObject({ group: "working", glyph: "working" });
		expect(classifyWorker(working).reason).toBeUndefined();
	});

	test("sorts PR states into review, ready and done", () => {
		expect(classifyWorker(worker({ status: "review_pending", prs: [pr()] }))).toMatchObject({ group: "in_review", glyph: "review" });
		expect(classifyWorker(worker({ status: "pr_open", prs: [pr({ state: "draft", ci: "pending" })] })).group).toBe("in_review");
		expect(classifyWorker(worker({ status: "mergeable", prs: [pr()] }))).toMatchObject({ group: "ready", glyph: "ready" });
		expect(classifyWorker(worker({ status: "merged", prs: [pr({ state: "merged" })] }))).toMatchObject({ group: "done", glyph: "merged" });
		expect(classifyWorker(worker({ status: "idle", prs: [pr({ state: "closed" }), pr({ state: "merged" })] }))).toMatchObject({ group: "done", glyph: "merged" });
		expect(classifyWorker(worker({ status: "idle", prs: [pr({ state: "closed" })] }))).toMatchObject({ group: "done", glyph: "ended" });
		expect(classifyWorker(worker({ isTerminated: true, status: "terminated" }))).toMatchObject({ group: "done", glyph: "ended" });
		expect(classifyWorker(worker())).toMatchObject({ group: "idle", glyph: "idle" });
	});
});

describe("groupWorkers", () => {
	test("keeps the fixed group order and drops empty groups", () => {
		const groups = groupWorkers(
			[
				classifyWorker(worker({ id: "done", isTerminated: true })),
				classifyWorker(worker({ id: "work", activity: { state: "active", lastActivityAt: "" } })),
				classifyWorker(worker({ id: "ask", status: "needs_input" })),
			],
			"urgency",
		);
		expect(groups.map((group) => group.id)).toEqual(["needs_you", "working", "done"]);
	});

	test("most urgent first, then most recent, within a group", () => {
		const queued = classifyWorker(worker({ id: "queued", updatedAt: minutesAgo(1), startupError: { code: "capacity_unavailable", message: "", at: minutesAgo(1) } }));
		const question = classifyWorker(worker({ id: "question", status: "needs_input", updatedAt: minutesAgo(50) }));
		const ciOld = classifyWorker(worker({ id: "ci-old", status: "ci_failed", updatedAt: minutesAgo(40) }));
		const ciNew = classifyWorker(worker({ id: "ci-new", status: "ci_failed", updatedAt: minutesAgo(2) }));
		const [needs] = groupWorkers([queued, ciOld, question, ciNew], "urgency");
		expect(needs.workers.map((w) => w.child.id)).toEqual(["question", "ci-new", "ci-old", "queued"]);
		const [recent] = groupWorkers([queued, ciOld, question, ciNew], "recent");
		expect(recent.workers.map((w) => w.child.id)).toEqual(["queued", "ci-new", "ci-old", "question"]);
		const [byName] = groupWorkers([queued, ciOld, question, ciNew], "name");
		expect(byName.workers.map((w) => w.child.id)).toEqual(["ci-new", "ci-old", "question", "queued"]);
	});

	test("groups a 60+ worker orchestrator without losing anyone", () => {
		const statuses = ["working", "needs_input", "ci_failed", "review_pending", "mergeable", "idle", "merged"] as const;
		const many = Array.from({ length: 66 }, (_, index) =>
			classifyWorker(
				worker({
					id: `w-${index}`,
					title: `worker-${index}`,
					status: statuses[index % statuses.length],
					activity: { state: statuses[index % statuses.length] === "working" ? "active" : "idle", lastActivityAt: "" },
					isTerminated: index % 11 === 0,
					updatedAt: minutesAgo(index),
					prs: statuses[index % statuses.length] === "idle" ? [] : [pr({ number: 9000 + index, state: statuses[index % statuses.length] === "merged" ? "merged" : "open" })],
				}),
			),
		);
		const groups = groupWorkers(many, "urgency");
		expect(groups.reduce((total, group) => total + group.workers.length, 0)).toBe(66);
		expect(groups.map((group) => group.id)).toEqual(["needs_you", "working", "in_review", "ready", "idle", "done"]);
	});
});

describe("search and filters", () => {
	const subject = classifyWorker(
		worker({
			title: "verify-issue-9200",
			branch: "ao/verify-9200",
			status: "ci_failed",
			prs: [pr({ url: "https://github.com/acme/agent/pull/9666", number: 9666, ci: "failing" })],
		}),
	);
	const other = classifyWorker(worker({ id: "w-2", title: "billing", prs: [pr({ url: "https://github.com/acme/control/pull/282", number: 282 })] }));
	const noPr = classifyWorker(worker({ id: "w-3", title: "docs" }));

	test("matches name, branch, PR number with or without #, repository and reason text", () => {
		const match = (query: string, extra = "") => workerMatches(subject, { ...NO_WORKER_FILTERS, query }, extra);
		expect(match("verify")).toBe(true);
		expect(match("ao/verify")).toBe(true);
		expect(match("9666")).toBe(true);
		expect(match("#9666")).toBe(true);
		expect(match("acme/agent")).toBe(true);
		expect(match("typecheck", "CI failing: typecheck")).toBe(true);
		expect(match("VERIFY 9666")).toBe(true);
		expect(match("billing")).toBe(false);
	});

	test("filters by repository and by having a pull request", () => {
		expect(workerMatches(other, { ...NO_WORKER_FILTERS, repositories: ["acme/control"] })).toBe(true);
		expect(workerMatches(subject, { ...NO_WORKER_FILTERS, repositories: ["acme/control"] })).toBe(false);
		expect(workerMatches(noPr, { ...NO_WORKER_FILTERS, hasPullRequest: true })).toBe(false);
		expect(workerMatches(other, { ...NO_WORKER_FILTERS, hasPullRequest: true })).toBe(true);
	});

	test("lists repositories once, sorted, and knows when filters are on", () => {
		expect(workerRepositories([subject.child, other.child, other.child, noPr.child])).toEqual(["acme/agent", "acme/control"]);
		expect(workerFiltersActive(NO_WORKER_FILTERS)).toBe(false);
		expect(workerFiltersActive({ ...NO_WORKER_FILTERS, query: "  " })).toBe(false);
		expect(workerFiltersActive({ ...NO_WORKER_FILTERS, hasPullRequest: true })).toBe(true);
	});
});

test("compactElapsed rounds down to now, minutes, hours and days", () => {
	expect(compactElapsed(minutesAgo(0.5), NOW)).toEqual({ unit: "now" });
	expect(compactElapsed(minutesAgo(12), NOW)).toEqual({ unit: "minutes", value: 12 });
	expect(compactElapsed(minutesAgo(150), NOW)).toEqual({ unit: "hours", value: 2 });
	expect(compactElapsed(minutesAgo(60 * 50), NOW)).toEqual({ unit: "days", value: 2 });
	expect(compactElapsed("not a date", NOW)).toBeNull();
});

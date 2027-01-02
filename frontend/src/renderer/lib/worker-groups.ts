import type { OrchestratorChildView } from "../hooks/useOrchestratorChildren";
import type { PullRequestFacts } from "../types/workspace";
import { prRepositoryFromUrl } from "./pr-display";

/**
 * The orchestrator inspector's Workers list, grouped by who owns the next step.
 * Pure: every rule reads the facts the control plane already sends for a child
 * session (status, activity, startup error, pull requests), so it is tested
 * without rendering and the sidebar's markers stay the vocabulary.
 */

export const WORKER_GROUPS = ["needs_you", "working", "in_review", "ready", "idle", "done"] as const;
export type WorkerGroupId = (typeof WORKER_GROUPS)[number];

/** The one status mark a row shows; the same shapes as the sidebar's. */
export type WorkerGlyph =
	| "input"
	| "attention"
	| "capacity"
	| "working"
	| "review"
	| "ready"
	| "merged"
	| "idle"
	| "ended";

/** Why a worker is in Needs you, shown as one line under its name. */
export type WorkerReason =
	| { kind: "question" }
	| { kind: "blocked" }
	| { kind: "ci_failing"; checks: string[] }
	| { kind: "changes_requested" }
	| { kind: "conflicts" }
	| { kind: "capacity" }
	| { kind: "startup_failed" };

export type ClassifiedWorker = {
	child: OrchestratorChildView;
	group: WorkerGroupId;
	glyph: WorkerGlyph;
	reason?: WorkerReason;
	/** Higher sorts first under "Most urgent first". */
	urgency: number;
	/** The moment the row's time counts from: last activity, or the start of a capacity wait. */
	since: string;
};

export const CAPACITY_UNAVAILABLE = "capacity_unavailable";

const isOpenPr = (pr: PullRequestFacts) => pr.state === "open" || pr.state === "draft";

/** The worker is queued for cloud capacity and will start by itself. */
export function isWaitingForCapacity(child: Pick<OrchestratorChildView, "startupError" | "runtimeState" | "isTerminated">): boolean {
	return !child.isTerminated && child.startupError?.code === CAPACITY_UNAVAILABLE && child.runtimeState !== "terminated";
}

export function classifyWorker(child: OrchestratorChildView): ClassifiedWorker {
	const base = { child, since: child.updatedAt };
	const open = child.prs.filter(isOpenPr);

	if (child.isTerminated) {
		return { ...base, group: "done", glyph: child.prs.some((pr) => pr.state === "merged") ? "merged" : "ended", urgency: 0 };
	}
	if (isWaitingForCapacity(child)) {
		return { ...base, group: "needs_you", glyph: "capacity", reason: { kind: "capacity" }, urgency: 1, since: child.startupError?.at || child.updatedAt };
	}
	// AO stopped trying to start it: only a person can retry or replace it.
	if (child.startupError && child.runtimeState === "terminated") {
		return { ...base, group: "needs_you", glyph: "attention", reason: { kind: "startup_failed" }, urgency: 3, since: child.startupError.at || child.updatedAt };
	}
	if (child.status === "needs_input" || child.activity?.state === "waiting_input" || child.activity?.state === "blocked") {
		const blocked = child.activity?.state === "blocked";
		return { ...base, group: "needs_you", glyph: "input", reason: { kind: blocked ? "blocked" : "question" }, urgency: 4 };
	}
	// A working agent wins over its PR state, as in the sidebar: it may be
	// fixing that very CI failure.
	if (child.activity?.state === "active" || child.status === "working") {
		return { ...base, group: "working", glyph: "working", urgency: 0 };
	}
	const failing = open.find((pr) => pr.ci === "failing");
	if (failing || child.status === "ci_failed") {
		const checks = failing?.failingChecks?.map((check) => check.name) ?? [];
		return { ...base, group: "needs_you", glyph: "attention", reason: { kind: "ci_failing", checks }, urgency: 3 };
	}
	if (child.status === "changes_requested" || open.some((pr) => pr.review === "changes_requested")) {
		return { ...base, group: "needs_you", glyph: "attention", reason: { kind: "changes_requested" }, urgency: 3 };
	}
	if (open.some((pr) => pr.mergeability === "conflicting")) {
		return { ...base, group: "needs_you", glyph: "attention", reason: { kind: "conflicts" }, urgency: 3 };
	}
	if (child.status === "mergeable" || child.status === "approved") {
		return { ...base, group: "ready", glyph: "ready", urgency: 0 };
	}
	if (open.length > 0) return { ...base, group: "in_review", glyph: "review", urgency: 0 };
	const merged = child.status === "merged" || child.prs.some((pr) => pr.state === "merged");
	if (merged || child.prs.length > 0) return { ...base, group: "done", glyph: merged ? "merged" : "ended", urgency: 0 };
	return { ...base, group: "idle", glyph: "idle", urgency: 0 };
}

export type WorkerSort = "urgency" | "recent" | "name";

export type WorkerFilters = {
	query: string;
	/** owner/name; empty keeps every repository. */
	repositories: readonly string[];
	hasPullRequest: boolean;
};

export const NO_WORKER_FILTERS: WorkerFilters = { query: "", repositories: [], hasPullRequest: false };

export function workerFiltersActive(filters: WorkerFilters): boolean {
	return filters.query.trim() !== "" || filters.repositories.length > 0 || filters.hasPullRequest;
}

/** Every repository the workers' pull requests are on, as owner/name. */
export function workerRepositories(children: readonly Pick<OrchestratorChildView, "prs">[]): string[] {
	const repositories = new Set<string>();
	for (const child of children) {
		for (const pr of child.prs) {
			const repository = prRepositoryFromUrl(pr.url);
			if (repository) repositories.add(repository);
		}
	}
	return [...repositories].sort((a, b) => a.localeCompare(b));
}

/**
 * Search reads the name, branch, PR numbers ("9666" or "#9666") and
 * repositories, plus any extra text the caller passes (the translated reason).
 */
export function workerMatches(worker: ClassifiedWorker, filters: WorkerFilters, extraText = ""): boolean {
	const { child } = worker;
	if (filters.hasPullRequest && child.prs.length === 0) return false;
	if (filters.repositories.length > 0) {
		const wanted = new Set(filters.repositories.map((repository) => repository.toLowerCase()));
		if (!child.prs.some((pr) => wanted.has((prRepositoryFromUrl(pr.url) ?? "").toLowerCase()))) return false;
	}
	const terms = filters.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length === 0) return true;
	const haystack = [
		child.title,
		child.branch,
		extraText,
		...child.prs.map((pr) => `#${pr.number} ${prRepositoryFromUrl(pr.url) ?? ""}`),
	]
		.join(" ")
		.toLowerCase();
	return terms.every((term) => haystack.includes(term));
}

function compareWorkers(sort: WorkerSort) {
	return (a: ClassifiedWorker, b: ClassifiedWorker): number => {
		if (sort === "name") return a.child.title.localeCompare(b.child.title) || a.child.id.localeCompare(b.child.id);
		if (sort === "urgency" && a.urgency !== b.urgency) return b.urgency - a.urgency;
		return Date.parse(b.since) - Date.parse(a.since) || a.child.id.localeCompare(b.child.id);
	};
}

/** One flat list in the chosen order. */
export function sortWorkers(workers: readonly ClassifiedWorker[], sort: WorkerSort): ClassifiedWorker[] {
	return [...workers].sort(compareWorkers(sort));
}

export type WorkerGroup = { id: WorkerGroupId; workers: ClassifiedWorker[] };

/** The groups that have workers, in their fixed order, each sorted. */
export function groupWorkers(workers: readonly ClassifiedWorker[], sort: WorkerSort): WorkerGroup[] {
	const compare = compareWorkers(sort);
	return WORKER_GROUPS.map((id) => ({ id, workers: workers.filter((worker) => worker.group === id).sort(compare) })).filter(
		(group) => group.workers.length > 0,
	);
}

/** Done starts collapsed; every other group starts open. */
export function isWorkerGroupOpenByDefault(id: WorkerGroupId): boolean {
	return id !== "done";
}

export type CompactTime = { unit: "now" } | { unit: "minutes" | "hours" | "days"; value: number };

/** A row's short time: now, 12m, 2h, 3d. */
export function compactElapsed(iso: string, now: number): CompactTime | null {
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) return null;
	const seconds = Math.max(0, (now - at) / 1000);
	if (seconds < 60) return { unit: "now" };
	if (seconds < 3600) return { unit: "minutes", value: Math.floor(seconds / 60) };
	if (seconds < 86_400) return { unit: "hours", value: Math.floor(seconds / 3600) };
	return { unit: "days", value: Math.floor(seconds / 86_400) };
}

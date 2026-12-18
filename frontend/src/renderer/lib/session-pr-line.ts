import type { PullRequestFacts } from "../types/workspace";

export type SessionPRLineKey =
	| "shell.prLine.conflicts"
	| "shell.prLine.ciFailing"
	| "shell.prLine.changesRequested"
	| "shell.prLine.checksRunning"
	| "shell.prLine.ready"
	| "shell.prLine.inReview"
	| "shell.prLine.draft"
	| "shell.prLine.merged"
	| "shell.prLine.closed";

export type SessionPRLine =
	| { key: SessionPRLineKey; number: number; total: number }
	| { key: "shell.prLine.allMerged"; total: number };

const OPEN_PR_PHRASES: Array<[SessionPRLineKey, (pr: PullRequestFacts) => boolean]> = [
	["shell.prLine.conflicts", (pr) => pr.mergeability === "conflicting"],
	["shell.prLine.ciFailing", (pr) => pr.ci === "failing"],
	["shell.prLine.changesRequested", (pr) => pr.review === "changes_requested"],
	["shell.prLine.checksRunning", (pr) => pr.ci === "pending"],
	["shell.prLine.ready", (pr) => pr.mergeability === "mergeable"],
	["shell.prLine.inReview", () => true],
];

function openPRPhrase(pr: PullRequestFacts): [SessionPRLineKey, number] {
	if (pr.state === "draft") return ["shell.prLine.draft", OPEN_PR_PHRASES.length];
	const rank = OPEN_PR_PHRASES.findIndex(([, matches]) => matches(pr));
	return [OPEN_PR_PHRASES[rank]![0], rank];
}

export function sessionPRLine(prs: readonly PullRequestFacts[]): SessionPRLine | undefined {
	if (prs.length === 0) return undefined;
	const total = prs.length;
	const open = prs.filter((pr) => pr.state === "open" || pr.state === "draft");
	if (open.length > 0) {
		let lead: { pr: PullRequestFacts; key: SessionPRLineKey; rank: number } | undefined;
		for (const pr of open) {
			const [key, rank] = openPRPhrase(pr);
			if (!lead || rank < lead.rank || (rank === lead.rank && pr.number > lead.pr.number)) lead = { pr, key, rank };
		}
		return { key: lead!.key, number: lead!.pr.number, total };
	}
	if (total > 1 && prs.every((pr) => pr.state === "merged")) return { key: "shell.prLine.allMerged", total };
	const newest = prs.reduce((a, b) => (b.number > a.number ? b : a));
	return { key: newest.state === "merged" ? "shell.prLine.merged" : "shell.prLine.closed", number: newest.number, total };
}

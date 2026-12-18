import type { BaseCIFailure, WorkspaceSession } from "../types/workspace";
import { isArchivedSession } from "./standalone-archive";

/** PRs held by the same failure share it: the same check failing on the same base head. */
export const baseFailureKey = (failure: BaseCIFailure) => [failure.repo, failure.branch, failure.check, failure.baseHead].join("\n");

export type BaseFailureGroup = { key: string; failure: BaseCIFailure; sessions: WorkspaceSession[] };

/** The live sessions a failing base check holds, one group per failure, the most held first. */
export function baseFailureGroups(sessions: WorkspaceSession[]): BaseFailureGroup[] {
	const groups = new Map<string, BaseFailureGroup>();
	for (const session of sessions) {
		if (!session.baseFailure || isArchivedSession(session)) continue;
		const key = baseFailureKey(session.baseFailure);
		const group = groups.get(key) ?? { key, failure: session.baseFailure, sessions: [] };
		// A fix any held PR knows of is the group's.
		if (!group.failure.fixPr && session.baseFailure.fixPr) group.failure = session.baseFailure;
		group.sessions.push(session);
		groups.set(key, group);
	}
	return [...groups.values()].sort((a, b) => b.sessions.length - a.sessions.length || a.key.localeCompare(b.key));
}

/** What the orchestrator is asked: why the base fails, and to get it fixed there. */
export function baseFailureOrchestratorMessage({ failure, sessions }: BaseFailureGroup): string {
	const held = sessions.map((session) => `#${session.baseFailure!.pr} (${session.id})`).join(", ");
	const fix = failure.fixPr ? ` PR #${failure.fixPr}${failure.fixSession ? ` (${failure.fixSession})` : ""} looks like it fixes it: get it merged.` : "";
	return [
		`Base CI is failing: ${failure.check} fails on ${failure.branch}'s head ${failure.baseHead.slice(0, 10)} in ${failure.repo}, and holds ${sessions.length} PR(s): ${held}.`,
		failure.url ? `Failing run: ${failure.url}` : "",
		`Find out why it fails on ${failure.branch} and have a worker fix it there (start one if nobody owns it).${fix}`,
	].filter(Boolean).join("\n");
}

/** What an agent held by its base's failure is told when a person wakes it anyway. */
export function wakeAnywayMessage(failure: BaseCIFailure): string {
	return `Your PR #${failure.pr} fails ${failure.check}, which fails on ${failure.branch}'s head too, so Orchestrator has not asked you to fix it. ` +
		"A person asked you to look anyway: if this PR can fix or work around the failure, do it and push; otherwise say why it is not this PR's to fix.";
}

const NODE_PREFIX = "base-ci:";

/** A graph node standing for a failing base check. */
export const isBaseFailureNode = (session: WorkspaceSession) => session.id.startsWith(NODE_PREFIX);

/**
 * `sessions` with one node per failing base check that holds any of them,
 * linked to each session it holds, or to the session fixing it, which holds
 * them in turn, once that session is shown.
 */
export function withBaseFailureNodes(sessions: WorkspaceSession[]): WorkspaceSession[] {
	const ids = new Set(sessions.map((session) => session.id));
	const nodes = baseFailureGroups(sessions).map(({ key, failure, sessions: held }): WorkspaceSession => {
		const blocked = new Set(held.map((session) => (session.baseFailure!.fixSession && ids.has(session.baseFailure!.fixSession) ? session.baseFailure!.fixSession : session.id)));
		return {
			id: NODE_PREFIX + key,
			workspaceId: held[0].workspaceId,
			workspaceName: held[0].workspaceName,
			hostId: held[0].hostId,
			title: failure.check,
			provider: held[0].provider,
			status: "ci_failed",
			updatedAt: held[0].updatedAt,
			prs: [],
			baseFailure: failure,
			blocks: [...blocked].map((id) => ({ number: 0, url: "", session: id })),
		};
	});
	return nodes.length > 0 ? [...nodes, ...sessions] : sessions;
}

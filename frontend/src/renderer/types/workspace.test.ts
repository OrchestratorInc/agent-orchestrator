// @vitest-environment node
import { describe, expect, it } from "vitest";
import { AGENT_OPTIONS } from "@aoagents/product-ui";
import {
	sessionWorkspaceReady,
	attentionZone,
	canArchiveWorkerSession,
	findProjectOrchestrator,
	newestActiveOrchestrator,
	orchestratorAgentSettingChanged,
	orchestratorHealth,
	sessionAgentExited,
	sessionIsActive,
	sessionNeedsAttention,
	sortedWorkerSessions,
	toAgentProvider,
	toSessionActivity,
	toSessionStatus,
	openPRs,
	mergedPRCount,
	primaryPR,
	sessionArtifacts,
	sortedPRs,
	trackerIssueLink,
	type AttentionZone,
	type PRState,
	type PullRequestFacts,
	type SessionArtifact,
	type SessionStatus,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "./workspace";

describe("trackerIssueLink", () => {
	it.each([
		["acme/project#42", "https://github.com/acme/project.git", "https://github.com/acme/project/issues/42", "acme/project", 42],
		["https://github.com/acme/project/issues/42", undefined, "https://github.com/acme/project/issues/42", "acme/project", 42],
		["https://gitlab.com/group/sub/repo/-/issues/7", undefined, "https://gitlab.com/group/sub/repo/-/issues/7", "group/sub/repo", 7],
		["https://gitlab.com/group/sub/repo/-/issues/incident/7", undefined, "https://gitlab.com/group/sub/repo/-/issues/incident/7", "group/sub/repo", 7],
		["acme/project#42", "git@github.com:acme/project.git", "https://github.com/acme/project/issues/42", "acme/project", 42],
		["group/sub/repo#7", "https://gitlab.com:8443/group/sub/repo.git", "https://gitlab.com:8443/group/sub/repo/-/issues/7", "group/sub/repo", 7],
	])("links manual issue %s with repository %s", (issueId, repository, url, repo, number) => {
		expect(trackerIssueLink(issueId, repository)).toEqual({ number, repo, url });
	});

	it.each([
		["group/repo#7", "https://gitlab.com/group/repo.git", undefined, "https://gitlab.com/group/repo/-/issues/7"],
		["group/sub/repo#7", "git@gitlab.com:group/sub/repo.git", undefined, "https://gitlab.com/group/sub/repo/-/issues/7"],
		["other/sub/repo#7", "http://gitlab.local:8080/group/repo.git", "gitlab", "http://gitlab.local:8080/other/sub/repo/-/issues/7"],
		["team/app#5", "https://acme.ghe.com/team/app.git", undefined, "https://acme.ghe.com/team/app/issues/5"],
		["team/app#5", "https://code.acme.test:8443/team/app.git", "github", "https://code.acme.test:8443/team/app/issues/5"],
		["team/app#5", "https://code.example.com/team/app.git", undefined, undefined],
		["team/app#5", undefined, undefined, undefined],
		["team/app#5", "https://github.com/team/app.git", undefined, "https://github.com/team/app/issues/5"],
	] as const)("resolves typed issue %s with repository %s and provider %s", (issueId, repository, provider, url) => {
		expect(trackerIssueLink(issueId, repository, provider)?.url).toBe(url);
	});

	it.each(["42", "#42"])("leaves bare number %s unlinked even with a repository", (issueId) => {
		expect(trackerIssueLink(issueId, "https://github.com/acme/project.git", "github")).toBeUndefined();
	});

	it.each([
		["https://example.com/acme/project/issues/42", undefined],
		["https://example.com/acme/project/issues/42", "https://github.com/acme/project.git"],
		["https://gitlab.local:8443/group/repo/-/issues/7", undefined],
		["https://gitlab.local:8443/group/repo/-/issues/7", "https://gitlab.local/group/repo.git"],
		["https://github.com/acme/project/-/issues/42", undefined],
		["https://gitlab.com/group/repo/issues/7", undefined],
		["https://github.com/acme/project/issues/incident/42", undefined],
		["https://gitlab.com/group/repo/-/issues/incident/", undefined],
		["https://gitlab.com/group/repo/-/issues/incident/incident/7", undefined],
		["https://gitlab.com/group/repo/-/issues/incident/-/issues/incident/5", undefined],
		["https://gitlab.com/group/repo/-/issues/-/issues/5", undefined],
	])("leaves issue URL %s unlinked with repository %s", (issueId, repository) => {
		expect(trackerIssueLink(issueId, repository, "gitlab")).toBeUndefined();
	});

	it("links an issue URL on the project's own self-hosted forge", () => {
		expect(trackerIssueLink("https://gitlab.local:8443/group/repo/-/issues/7", "https://gitlab.local:8443/group/repo.git", "gitlab")).toEqual({
			number: 7,
			repo: "group/repo",
			url: "https://gitlab.local:8443/group/repo/-/issues/7",
		});
	});

	it("links an incident URL on the project's own self-hosted forge", () => {
		expect(trackerIssueLink("https://gitlab.local:8443/group/repo/-/issues/incident/7", "https://gitlab.local:8443/group/repo.git", "gitlab")?.url).toBe("https://gitlab.local:8443/group/repo/-/issues/incident/7");
	});

	it("uses the known web origin for an SSH port", () => {
		expect(trackerIssueLink("acme/project#42", "ssh://git@github.com:22/acme/project.git")?.url).toBe("https://github.com/acme/project/issues/42");
	});

	it("keeps an explicit HTTP browser origin", () => {
		expect(trackerIssueLink("acme/project#42", "http://gitlab.com:8080/acme/project.git")?.url).toBe("http://gitlab.com:8080/acme/project/-/issues/42");
	});

	it.each(["https://bitbucket.org/acme/project.git", "https://code.example.com/acme/project.git"])("leaves an unproven browser origin unlinked: %s", (repository) => {
		expect(trackerIssueLink("acme/project#42", repository)).toBeUndefined();
	});

	it("leaves a self-hosted SSH browser port unresolved", () => {
		expect(trackerIssueLink("acme/project#42", "ssh://git@gitlab.local:2222/acme/project.git", "gitlab")).toBeUndefined();
	});

	it("uses explicit provider metadata for a self-hosted repository", () => {
		expect(trackerIssueLink("acme/project#42", "https://code.example.com:8443/acme/project.git", "gitlab")?.url).toBe("https://code.example.com:8443/acme/project/-/issues/42");
	});

	it.each([
		["github:acme/project#42", { number: 42, repo: "acme/project", url: "https://github.com/acme/project/issues/42" }],
		["github:acme/.github#3", { number: 3, repo: "acme/.github", url: "https://github.com/acme/.github/issues/3" }],
		["gitlab:group/sub/repo#7", { number: 7, repo: "group/sub/repo", url: "https://gitlab.com/group/sub/repo/-/issues/7" }],
		[
			"github:team/app#12@acme.ghe.com",
			{ number: 12, repo: "team/app", url: "https://acme.ghe.com/team/app/issues/12" },
		],
		[
			"gitlab:group/repo#7@gitlab.local:8443",
			{ number: 7, repo: "group/repo", url: "https://gitlab.local:8443/group/repo/-/issues/7" },
		],
	])("links intake id %s to its forge page", (issueId, link) => {
		expect(trackerIssueLink(issueId)).toEqual({ ...link, intake: true });
	});

	it.each([
		undefined,
		"Fix fallback renderer",
		"42",
		"github:42",
		"github:acme/project#0",
		"github:acme/project/extra#42",
		"github:acme/project#42@acme.ghe.com/path",
		"gitlab:repo#7",
		"gitlab:group/repo#7@evil.example/path",
		"github:acme/project#42 extra",
		"https://github.com/acme/project/issues/0",
		"https://user:password@github.com/acme/project/issues/42",
		"javascript://github.com/acme/project/issues/42",
		"github:acme/..#42",
		"github:acme/project#9007199254740992",
	])("leaves %s unlinked", (issueId) => {
		expect(trackerIssueLink(issueId)).toBeUndefined();
	});
});

function sessionWith(overrides: Partial<WorkspaceSession>): WorkspaceSession {
	return {
		id: "sess-1",
		workspaceId: "ws-1",
		workspaceName: "my-app",
		title: "fix-bug",
		provider: "claude-code",
		branch: "feat/x",
		status: "working",
		updatedAt: "2026-01-01T00:00:00Z",
		prs: [],
		...overrides,
	};
}

const pr = (overrides: Partial<PullRequestFacts> & { number: number; state: PRState }): PullRequestFacts => ({
	url: `https://example.com/pr/${overrides.number}`,
	ci: "passing",
	review: "approved",
	mergeability: "mergeable",
	reviewComments: false,
	updatedAt: "2026-01-01T00:00:00Z",
	...overrides,
});

describe("toSessionStatus", () => {
	it("passes through a known status", () => {
		expect(toSessionStatus("mergeable")).toBe("mergeable");
		expect(toSessionStatus("no_signal")).toBe("no_signal");
		expect(toSessionStatus("exited")).toBe("exited");
	});

	it("keeps a backend merged status even when the session is terminated", () => {
		expect(toSessionStatus("merged", true)).toBe("merged");
	});

	it("uses terminated only as a fallback when a terminated session has no known status", () => {
		expect(toSessionStatus(undefined, true)).toBe("terminated");
	});

	it("falls back to unknown for an unknown live status", () => {
		expect(toSessionStatus("bogus")).toBe("unknown");
		expect(toSessionStatus(undefined)).toBe("unknown");
	});
});

describe("toSessionActivity", () => {
	it.each(["active", "idle", "waiting_input", "blocked", "exited"] as const)(
		"passes through the known state %s",
		(state) => {
			expect(toSessionActivity({ state })?.state).toBe(state);
		},
	);

	it("falls back to unknown for an unrecognized state", () => {
		expect(toSessionActivity({ state: "bogus" })?.state).toBe("unknown");
	});

	it("returns undefined for a missing activity", () => {
		expect(toSessionActivity(undefined)).toBeUndefined();
		expect(toSessionActivity(null)).toBeUndefined();
	});
});

describe("sortedWorkerSessions", () => {
	it("orders imports not opened yet by the source chat's last activity, not the import time", () => {
		const imported = (id: string, lastActivityAt: string, createdAt: string) =>
			sessionWith({ id, needsResume: true, createdAt, activity: { state: "exited", lastActivityAt } });
		const sessions = [
			imported("oldest", "2026-10-15T04:11:25Z", "2026-11-09T16:13:54.159Z"),
			imported("newest", "2026-10-26T06:06:05Z", "2026-11-09T16:13:54.137Z"),
			sessionWith({ id: "native", createdAt: "2026-10-20T00:00:00Z", lastInteractionAt: "2026-10-20T00:00:00Z" }),
		];
		expect(sortedWorkerSessions(sessions).map((s) => s.id)).toEqual(["newest", "native", "oldest"]);
	});
});

describe("sessionIsActive", () => {
	it("keeps a merged session active until its runtime is terminated", () => {
		expect(sessionIsActive(sessionWith({ status: "merged", isTerminated: false }))).toBe(true);
		expect(sessionIsActive(sessionWith({ status: "merged", isTerminated: true }))).toBe(false);
	});

	it("is false for a terminated session", () => {
		expect(sessionIsActive(sessionWith({ status: "terminated" }))).toBe(false);
	});

	it("is true for in-progress statuses", () => {
		expect(sessionIsActive(sessionWith({ status: "working" }))).toBe(true);
		expect(sessionIsActive(sessionWith({ status: "pr_open" }))).toBe(true);
		expect(sessionIsActive(sessionWith({ status: "exited" }))).toBe(true);
	});
});

describe("canArchiveWorkerSession", () => {
	it("lets a live local, remote, or Cloud worker be archived from its own session", () => {
		expect(canArchiveWorkerSession(sessionWith({ status: "working" }))).toBe(true);
		expect(canArchiveWorkerSession(sessionWith({ status: "working", hostId: "host-1" }))).toBe(true);
		expect(canArchiveWorkerSession(sessionWith({ status: "working", cloud: { orgId: "org-1" } }))).toBe(true);
	});

	it("leaves orchestrators, ended sessions, and sessions shared from another organization alone", () => {
		expect(canArchiveWorkerSession(sessionWith({ kind: "orchestrator" }))).toBe(false);
		expect(canArchiveWorkerSession(sessionWith({ isTerminated: true }))).toBe(false);
		expect(canArchiveWorkerSession(sessionWith({ status: "working", cloud: { orgId: "org-1", shared: true } }))).toBe(false);
	});
});

describe("sessionAgentExited", () => {
	it.each([undefined, false])(
		"rejects a terminated status when isTerminated is %s",
		(isTerminated) => {
			expect(
				sessionAgentExited(
					sessionWith({
						status: "terminated",
						isTerminated,
						activity: { state: "exited", lastActivityAt: "2026-09-21T00:00:00Z" },
					}),
				),
			).toBe(false);
		},
	);
});

describe("findProjectOrchestrator", () => {
	function workspaceWith(sessions: WorkspaceSession[]): WorkspaceSummary {
		return { id: "skills", name: "skills", path: "/tmp/skills", sessions };
	}

	it("skips a terminated orchestrator that precedes the live one", () => {
		// Regression: the daemon lists sessions by spawn number, so a dead
		// orchestrator (zellij session deleted) sorts before its live successor.
		// Picking it sent the Orchestrator button to an instant "[process exited]".
		const dead = sessionWith({ id: "skills-4", kind: "orchestrator", status: "terminated" });
		const live = sessionWith({ id: "skills-5", kind: "orchestrator", status: "needs_input" });
		const worker = sessionWith({ id: "skills-6", kind: "worker", status: "working" });
		expect(findProjectOrchestrator([workspaceWith([dead, live, worker])], "skills")).toBe(live);
	});

	it("prefers the newest live orchestrator when multiple replacements overlap", () => {
		const older = sessionWith({ id: "skills-4", kind: "orchestrator", status: "idle", provider: "claude-code" });
		const newer = sessionWith({ id: "skills-5", kind: "orchestrator", status: "working", provider: "codex" });
		expect(findProjectOrchestrator([workspaceWith([older, newer])], "skills")).toBe(newer);
	});

	it("returns undefined when every orchestrator is terminated", () => {
		const dead = sessionWith({ id: "skills-4", kind: "orchestrator", status: "terminated" });
		expect(findProjectOrchestrator([workspaceWith([dead])], "skills")).toBeUndefined();
	});

	it("ignores live workers when looking for an orchestrator", () => {
		const worker = sessionWith({ id: "skills-6", kind: "worker", status: "working" });
		expect(findProjectOrchestrator([workspaceWith([worker])], "skills")).toBeUndefined();
	});

	it("returns undefined for an unknown project", () => {
		const live = sessionWith({ id: "skills-5", kind: "orchestrator", status: "working" });
		expect(findProjectOrchestrator([workspaceWith([live])], "other")).toBeUndefined();
	});

	it("selects the newest active orchestrator, not the first active one", () => {
		const older = sessionWith({
			id: "skills-1",
			kind: "orchestrator",
			status: "working",
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z",
		});
		const newer = sessionWith({
			id: "skills-2",
			kind: "orchestrator",
			status: "working",
			createdAt: "2026-01-02T00:00:00Z",
			updatedAt: "2026-01-02T00:00:00Z",
		});
		expect(findProjectOrchestrator([workspaceWith([older, newer])], "skills")).toBe(newer);
	});

	it("uses updatedAt and id as newest orchestrator tie breakers", () => {
		const oldUpdate = sessionWith({
			id: "skills-2",
			kind: "orchestrator",
			status: "working",
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z",
		});
		const newUpdate = sessionWith({
			id: "skills-1",
			kind: "orchestrator",
			status: "working",
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-02T00:00:00Z",
		});
		const sameTimesHigherID = sessionWith({
			id: "skills-3",
			kind: "orchestrator",
			status: "working",
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-02T00:00:00Z",
		});
		expect(newestActiveOrchestrator([oldUpdate, newUpdate])).toBe(newUpdate);
		expect(newestActiveOrchestrator([newUpdate, sameTimesHigherID])).toBe(sameTimesHigherID);
	});
});

describe("sessionNeedsAttention", () => {
	it.each(["needs_input", "exited", "no_signal", "changes_requested", "ci_failed", "unknown"] as const)(
		"is true for %s",
		(status) => {
			expect(sessionNeedsAttention(sessionWith({ status }))).toBe(true);
		},
	);

	it("treats no_signal as needing attention", () => {
		expect(sessionNeedsAttention(sessionWith({ status: "no_signal" }))).toBe(true);
	});

	it("is false for statuses that don't need the user", () => {
		expect(sessionNeedsAttention(sessionWith({ status: "working" }))).toBe(false);
		expect(sessionNeedsAttention(sessionWith({ status: "mergeable" }))).toBe(false);
		expect(sessionNeedsAttention(sessionWith({ status: "review_pending" }))).toBe(false);
	});
});

describe("orchestratorHealth", () => {
	const orchestratorWith = (overrides: Partial<WorkspaceSession>) =>
		sessionWith({
			id: "skills-orchestrator",
			kind: "orchestrator",
			status: "working",
			createdAt: "2026-01-02T00:00:00Z",
			updatedAt: "2026-01-02T00:00:00Z",
			...overrides,
		});
	const project = (sessions: WorkspaceSession[], orchestratorAgent: WorkspaceSummary["orchestratorAgent"] = "codex"): WorkspaceSummary => ({
		id: "skills",
		name: "skills",
		path: "/tmp/skills",
		orchestratorAgent,
		sessions,
	});

	it("reports duplicates before anything else", () => {
		const older = orchestratorWith({ id: "skills-1", provider: "codex", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
		const newest = orchestratorWith({ id: "skills-2", provider: "claude-code", roleAgent: "codex" });
		expect(orchestratorHealth(project([older, newest]))).toEqual({
			state: "duplicates",
			message:
				"Multiple orchestrators are active. The newest one is used; stale ones will be cleaned up on daemon reconcile.",
		});
	});

	it("is ok after the orchestrator was switched to another agent", () => {
		// The project still names Codex; the user switched its orchestrator to Claude Code.
		expect(orchestratorHealth(project([orchestratorWith({ provider: "claude-code", roleAgent: "codex" })]))).toEqual({ state: "ok" });
	});

	it("is ok for an orchestrator from before the daemon recorded its role agent", () => {
		expect(orchestratorHealth(project([orchestratorWith({ provider: "claude-code" })]))).toEqual({ state: "ok" });
	});

	it("is ok when the setting changed to the agent the orchestrator already runs", () => {
		expect(orchestratorHealth(project([orchestratorWith({ provider: "claude-code", roleAgent: "codex" })], "claude-code"))).toEqual({ state: "ok" });
	});

	it("reports a setting changed after the orchestrator's agent was chosen, without pressing for a restart", () => {
		const health = orchestratorHealth(project([orchestratorWith({ provider: "codex", roleAgent: "codex" })], "claude-code"));
		expect(health).toEqual({
			state: "agent_setting_changed",
			message:
				"This project's orchestrator agent is now Claude Code. The running orchestrator stays on Codex; a restart starts a new one on Claude Code.",
		});
	});
});

describe("orchestratorAgentSettingChanged", () => {
	it("never reads the running agent alone as drift", () => {
		expect(orchestratorAgentSettingChanged({ orchestratorAgent: "codex" }, { provider: "claude-code" })).toBe(false);
		expect(orchestratorAgentSettingChanged({ orchestratorAgent: "codex" }, { provider: "claude-code", roleAgent: "codex" })).toBe(false);
	});

	it("reads a later change to the setting as drift until the orchestrator runs that agent", () => {
		expect(orchestratorAgentSettingChanged({ orchestratorAgent: "goose" }, { provider: "claude-code", roleAgent: "codex" })).toBe(true);
		expect(orchestratorAgentSettingChanged({ orchestratorAgent: "goose" }, { provider: "goose", roleAgent: "codex" })).toBe(false);
	});

	it("reports nothing without a configured agent or an orchestrator", () => {
		expect(orchestratorAgentSettingChanged({}, { provider: "claude-code", roleAgent: "codex" })).toBe(false);
		expect(orchestratorAgentSettingChanged({ orchestratorAgent: "codex" }, undefined)).toBe(false);
	});
});

describe("toAgentProvider", () => {
	it.each(AGENT_OPTIONS)("passes through the shared provider %s", (provider) => {
		expect(toAgentProvider(provider)).toBe(provider);
	});
	it("passes through Prime Agent", () => {
		expect(toAgentProvider("prime-agent")).toBe("prime-agent");
	});

	it("defaults unknown and undefined providers to codex", () => {
		expect(toAgentProvider("totally-unknown")).toBe("codex");
		expect(toAgentProvider(undefined)).toBe("codex");
	});

	it("keeps the fake harness (test sessions must not normalize to codex)", () => {
		expect(toAgentProvider("fake")).toBe("fake");
	});
});

describe("PR helpers", () => {
	const session = sessionWith({
		prs: [
			pr({ number: 41, state: "open" }),
			pr({ number: 42, state: "draft" }),
			pr({ number: 40, state: "merged" }),
			pr({ number: 39, state: "closed" }),
		],
	});

	it("sortedPRs orders open, draft, merged, closed then by number", () => {
		expect(sortedPRs(session).map((p) => p.number)).toEqual([41, 42, 40, 39]);
	});

	it("openPRs returns open and draft only", () => {
		expect(
			openPRs(session)
				.map((p) => p.number)
				.sort(),
		).toEqual([41, 42]);
	});

	it("mergedPRCount counts merged PRs", () => {
		expect(mergedPRCount(session)).toBe(1);
	});

	it("primaryPR is the highest-priority PR (open before merged)", () => {
		expect(primaryPR(session)?.number).toBe(41);
	});

	it("primaryPR is undefined when there are no PRs", () => {
		expect(primaryPR(sessionWith({ prs: [] }))).toBeUndefined();
	});
});

describe("sessionArtifacts", () => {
	const artifact = (overrides: Partial<SessionArtifact> & { path: string }): SessionArtifact => ({
		kind: "file",
		name: overrides.path,
		size: 0,
		updatedAt: "2026-01-01T00:00:00Z",
		...overrides,
	});

	it("returns the artifact files when outputType is artifact", () => {
		const session = sessionWith({
			outputType: "artifact",
			artifactFiles: [artifact({ path: "report.md", kind: "markdown" })],
		});
		expect(sessionArtifacts(session)).toEqual([artifact({ path: "report.md", kind: "markdown" })]);
	});

	it("is empty when outputType is pr, even if artifactFiles is populated", () => {
		const session = sessionWith({
			outputType: "pr",
			artifactFiles: [artifact({ path: "report.md" })],
		});
		expect(sessionArtifacts(session)).toEqual([]);
	});

	it("returns the artifact files when outputType is pr_artifact (a session with both)", () => {
		const session = sessionWith({
			outputType: "pr_artifact",
			artifactFiles: [artifact({ path: "report.md", kind: "markdown" })],
		});
		expect(sessionArtifacts(session)).toEqual([artifact({ path: "report.md", kind: "markdown" })]);
	});

	it("lists the newest artifact first, not alphabetically", () => {
		const session = sessionWith({
			outputType: "artifact",
			artifactFiles: [
				artifact({ path: "a-old.md", updatedAt: "2026-01-01T00:00:00Z" }),
				artifact({ path: "z-new.md", updatedAt: "2026-01-03T00:00:00Z" }),
				artifact({ path: "m-mid.md", updatedAt: "2026-01-02T00:00:00Z" }),
			],
		});
		expect(sessionArtifacts(session).map((file) => file.path)).toEqual(["z-new.md", "m-mid.md", "a-old.md"]);
	});

	it("is empty when outputType is artifact but artifactFiles is absent", () => {
		expect(sessionArtifacts(sessionWith({ outputType: "artifact" }))).toEqual([]);
	});
});

describe("attentionZone", () => {
	const cases: Array<[SessionStatus, AttentionZone]> = [
		["mergeable", "merge"],
		["approved", "merge"],
		["needs_input", "action"],
		["exited", "action"],
		["no_signal", "action"],
		["ci_failed", "action"],
		["changes_requested", "action"],
		["unknown", "action"],
		["review_pending", "pending"],
		["pr_open", "pending"],
		["draft", "pending"],
		["working", "working"],
		["idle", "working"],
		["merged", "merge"],
		["terminated", "done"],
	];

	it.each(cases)("buckets %s into the %s zone", (status, zone) => {
		expect(attentionZone(sessionWith({ status }))).toBe(zone);
	});

	it("prioritizes merge as the highest-ROI zone", () => {
		// merge is checked before action/pending so an approved PR always surfaces.
		expect(attentionZone(sessionWith({ status: "approved" }))).toBe("merge");
	});
});

describe("sessionWorkspaceReady", () => {
	it("follows the daemon's published workspace, not the start state", () => {
		expect(sessionWorkspaceReady({ workspacePublished: false })).toBe(false);
		expect(sessionWorkspaceReady({ workspacePublished: true })).toBe(true);
		// An older daemon that does not report it.
		expect(sessionWorkspaceReady({})).toBe(true);
	});
});

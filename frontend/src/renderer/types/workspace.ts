import { bundleDirectory, deliverableArtifacts, type Deliverable } from "../../../../packages/shared/artifacts/deliverables";
import { attentionZone as presentationAttentionZone } from "../lib/session-presentation";
import {
	AGENT_OPTIONS,
	agentLabel,
	otherOpenCode,
	toKanbanColumn,
	toSessionActivity,
	toSessionStatus,
	type AgentId,
	type BoardTrackerIssue,
	type KanbanColumn,
	type SessionActivity,
	type SessionActivityState,
	type SessionStatus,
} from "@aoagents/product-ui";

import type { CloudCpSessionAgentUsageLimit } from "../lib/cloud-cp/types";
import type { ReviewerHarnessId } from "../lib/reviewer-harnesses";

export { toKanbanColumn, toSessionActivity, toSessionStatus };
export type { KanbanColumn, SessionActivity, SessionActivityState, SessionStatus };

export type AgentProvider = AgentId | "fake";

/** A file changed in a worker workspace (drives the review rail). */
export type ChangedFile = {
	path: string;
	additions: number;
	deletions: number;
	staged?: boolean;
};

export type SessionKind = "worker" | "orchestrator";

/** Lifecycle state of a single pull request, mirrors the daemon's enum. */
export type PRState = "open" | "draft" | "merged" | "closed";

/**
 * One attributed pull request, mirroring the daemon's SessionPRFacts wire shape.
 * A session can own many (e.g. a stack), so {@link WorkspaceSession.prs} is a
 * list. The wire carries no source/target branch, so the UI renders a flat
 * list of PRs, not a stack tree; `stackParent` only says which open PR a
 * stacked PR waits on.
 */
export type PullRequestFacts = {
	url: string;
	number: number;
	state: PRState;
	ci: string;
	review: string;
	mergeability: string;
	failingChecks?: Array<{
		name: string;
		status: "failed" | "cancelled";
		conclusion: string;
		url?: string;
	}>;
	reviewComments: boolean;
	updatedAt: string;
	/** The open PR whose branch this PR targets; absent when its base has no open PR. */
	stackParent?: number;
	/** Absent, like the totals and counts below, until the provider reported it or from an older daemon. */
	title?: string;
	additions?: number;
	deletions?: number;
	changedFiles?: number;
	/** An open PR's checks by where they stand; running includes queued ones. */
	checks?: PRCheckCounts;
};

export type PRCheckCounts = { passed: number; failed: number; running: number; skipped: number; cancelled: number };

/** What kind of durable output a session has produced, when known. */
export type SessionOutputType = "none" | "pr" | "artifact" | "pr_artifact";

/** One kind of file a worker can leave in its session-owned artifact directory. */
export type ArtifactKind = "html" | "markdown" | "file";

/**
 * One file present in a session's artifact directory, mirroring the daemon's
 * SessionArtifact wire shape. `previewUrl` is only set for `html` artifacts,
 * which route through the existing Browser preview flow; `markdown`/`file`
 * artifacts have no preview URL and open in the Files inspector instead.
 * `rawUrl` is set for every kind: it is the artifact preview origin's raw
 * byte fetch, a distinct host from the workspace preview origin, so it can
 * never resolve to a workspace-relative file of the same path.
 */
export type SessionArtifact = {
	/** The artifact's identity, kept when its file is renamed. */
	id?: string;
	deleteToken?: string;
	kind: ArtifactKind;
	name: string;
	path: string;
	previewUrl?: string;
	rawUrl?: string;
	/**
	 * The page on its own inline origin, for framing it in the chat thread: its
	 * files load same-origin there, and the daemon refuses that origin. html only.
	 */
	inlineUrl?: string;
	size: number;
	updatedAt: string;
	/** Set on a file the agent registered with `ao artifact add`. */
	registered?: boolean;
	/** The paths the artifact had before it was renamed, latest last. */
	previousPaths?: string[];
	/** The file's public link while it is published from this computer. */
	shareUrl?: string;
	/** A cloud file's SHA-256, from its listing: the Publish button compares it with the published one. */
	sha256?: string;
	/** Who shareUrl opens for, as this computer last recorded it; the link list has the final say. */
	shareAccess?: "restricted" | "anyone";
};

/** The daemon-committed controller currently responsible for the session. */
export type SessionMode = "chat" | "tui";

/** One stage of an asynchronous Chat start. */
export type SessionProvisionStep = {
	id: "fetch" | "worktree" | "setup" | "agent";
	status: "pending" | "running" | "done";
	startedAt?: string;
	endedAt?: string;
};

/** The daemon's observed branch facts. `unpushed` equals `commits` until the branch reaches its remote. */
export type SessionBranchState = {
	branch?: string;
	commits: number;
	remoteBranch?: string;
	/** The commit the remote branch points at, as last read. */
	remoteHead?: string;
	unpushed: number;
	/**
	 * Commits the remote branch has that the branch lacks, as of the last fetch
	 * (someone else pushed, or it was force-moved). A plain push would be
	 * refused while above zero. Absent from daemons that predate it.
	 */
	remoteAhead?: number;
	/** Short name of the branch commits and behind are counted against, such as "main". Absent when the daemon only knows the base as a commit. */
	base?: string;
	/** The exact ref that was read for base, such as "origin/main". */
	baseRef?: string;
	/** Commits on base the branch does not have. Only meaningful when base is set. */
	behind: number;
	/** Merging into base would conflict, read locally. Absent from daemons that predate it. */
	conflicts?: boolean;
	/** The branch's tip commit. */
	head?: string;
};

/** The session's current launch still runs a harness release an update has replaced. */
export type SessionStaleBinary = { version: string; since: string; switchFailedAt?: string };

/**
 * The other end of a blocking relation: a PR (its number and URL, and the
 * session that owns it when known), or a session alone (number 0, no URL),
 * which an agent declared it waits on.
 */
export type PRBlockLink = { number: number; url: string; session?: string };

/** A check failing on a session's PR that fails on its base branch's head too: the base's to fix. */
export type BaseCIFailure = {
	pr: number;
	/** host/owner/repo. */
	repo: string;
	branch: string;
	baseHead: string;
	check: string;
	/** The base's failing run. */
	url?: string;
	fixPr?: number;
	fixUrl?: string;
	fixSession?: string;
};

export type WorkspaceSession = {
	workspaceCleanup?: "pending" | "removed" | "preserved_dirty" | "failed" | "not_applicable";
	/** The cleanup was started by a sweep, not an archive: its state raises no app feedback. */
	workspaceCleanupReportOnly?: boolean;
	id: string;
	url?: string;
	/** Installation ID of the daemon that owns this session; absent for local and Cloud. */
	hostId?: string;
	terminalHandleId?: string;
	/** Opaque controller generation; changes even when a restarted PTY reuses its handle. */
	terminalGeneration?: string;
	workspaceId: string;
	workspaceName: string;
	title: string;
	/** Raw issue/task identifier from the daemon. Intake ids are provider-prefixed. */
	issueId?: string;
	provider: AgentProvider;
	/**
	 * The agent the project named for this session's role when the session's
	 * agent was last chosen: at spawn, or by switching agents. Absent for
	 * sessions from before the daemon recorded it.
	 */
	roleAgent?: AgentProvider;
	model?: string;
	effort?: string;
	/** Reviewer selected for this session; absent means use the project default. */
	reviewerHarness?: ReviewerHarnessId;
	/** Per-session reviewer override, including hidden fields preserved across saves. */
	reviewerConfig?: {
		model?: string;
		mode?: string;
		effort?: string;
		permissions?: string;
	};
	/** Whether the daemon may automatically review this session after it becomes idle. */
	autoReviewEnabled?: boolean;
	kind?: SessionKind;
	/**
	 * Which controller is currently committed for this session. The session
	 * surface renders from THIS value, never from the current creation default.
	 * Only the daemon's durable interface-transition coordinator may change it.
	 */
	mode?: SessionMode;
	branch?: string;
	status: SessionStatus;
	/** Stack-aware PR context derived by the daemon independently of runtime activity. */
	scmStatus?: SessionStatus;
	/**
	 * Board lane derived by the daemon from durable delivery facts (PR
	 * lifecycle, CI, review threads, review runs): `validating` while a PR is
	 * on its way, `needs_attention` for failing CI or conflicts nobody is
	 * fixing, `ready` once only approval and the merge are left, `finished`
	 * once every PR merged or closed. The board groups by this
	 * and never re-derives a lane from {@link status}. For a daemon too old to
	 * send one, {@link toKanbanColumn} keeps the placement the status already
	 * implied rather than inventing a new one.
	 */
	kanbanColumn?: KanbanColumn;
	/**
	 * Phrase the daemon derived for what is happening inside
	 * {@link kanbanColumn} — "Reviewing", "Fixing CI failures", "Needs
	 * approval". It arrives renderable, so the UI prints it rather than mapping it.
	 * Absent from a daemon too old to send one, which keeps the label
	 * {@link status} already produced.
	 */
	displayStatus?: string;
	/**
	 * What happens next to the session's open PR work while its agent is not
	 * working, and when ("Follow-up due 11:16", "Waiting on CI since 10:52",
	 * "Reminded 3 times, needs you"). Daemon-derived and renderable as-is.
	 */
	nextStep?: string;
	/** The PRs {@link nextStep} names by number ("#11855"), each with its URL. */
	nextStepLinks?: { text: string; url?: string; session?: string }[];
	/**
	 * What this session waits on: the PRs and sessions it declared, the PRs
	 * its PR bodies name, the PR each is stacked on, and the open PR fixing a
	 * check that fails on their base, each PR with the session that owns it
	 * when known. Never the session's own PRs.
	 */
	blockedBy?: PRBlockLink[];
	/** The open PRs and sessions waiting on this session or its PRs. */
	blocks?: PRBlockLink[];
	/** A check failing on one of its open PRs that fails on the base branch too. */
	baseFailure?: BaseCIFailure;
	statusReadiness?: "checking" | "ready" | "unavailable";
	/**
	 * How far this session's start-up got. A Chat spawn answers as soon as the
	 * session is addressable, so a session can be open and typeable while its
	 * worktree and agent are still being created ("provisioning"), and a start
	 * that fails leaves the session in place ("failed") with
	 * {@link provisionError} explaining why. Absent means ready — which is also
	 * what every session created before asynchronous spawn reads as.
	 */
	provisionState?: "provisioning" | "ready" | "failed";
	/** Why a failed start stopped, in the daemon's words. */
	provisionError?: string;
	/**
	 * What the failed step printed (a Cloud start's redacted detail: git's
	 * output and the repositories' state for a failed checkout), shown as is
	 * under {@link provisionError}.
	 */
	provisionErrorDetail?: string;
	/**
	 * The checklist an asynchronous start works through, in order. A step still
	 * "running" on a failed session is the step that failed.
	 */
	provisionSteps?: SessionProvisionStep[];
	/**
	 * The daemon has a recorded workspace for this session, so workspace reads
	 * can succeed. Absent from older daemons, which is treated as published.
	 */
	workspacePublished?: boolean;
	/** The daemon's observed branch facts: commits on top of the base and whether they reached the remote. */
	branchState?: SessionBranchState;
	/** Set while the task's generated branch name is on the way; keep `branch` private meanwhile. */
	branchNaming?: boolean;
	/** Set while this launch runs a harness release an update replaced; it moves to `version` when idle. */
	staleBinary?: SessionStaleBinary;
	/** Durable runtime fact from the daemon; independent of the derived SCM-aware status. */
	isTerminated?: boolean;
	/** Whether the cloud worker has a current control-plane connection. */
	runtimeConnected?: boolean;
	chatProviderPreserved?: boolean;
	/** An imported chat not opened yet: it has no AO workspace until it resumes. */
	needsResume?: boolean;
	/** User preference to tear down this session when its PR set completes through a merge. */
	terminateOnPrMerge?: boolean;
	/** Whether SCM review feedback is automatically injected into the worker. */
	autoInjectReview?: boolean;
	/** Whether CI failures are automatically injected into the worker. */
	autoInjectCI?: boolean;
	/** Whether merge conflicts are automatically injected into the worker. Absent where they follow autoInjectCI: an older daemon, and Cloud. */
	autoInjectConflicts?: boolean;
	/** The Orchestrator Cloud session this session moved to; it is archived here and continues there. */
	movedTo?: { orgId: string; sessionId: string; at?: string };
	/** The move to Orchestrator Cloud whose export pushed this session and did not finish. */
	moveStarted?: string;
	/** The outside bot that drives this session through its Cloud key. */
	ownerName?: string;
	/** The Cloud session that started this one on this computer. */
	cloudOrigin?: { sessionId: string; name: string; projectName: string };
	/** The session that started this one, if any. */
	parentSessionId?: string;
	/** ISO timestamp from the daemon — used for relative time in the inspector. */
	createdAt?: string;
	/** ISO timestamp from the daemon. */
	updatedAt: string;
	/** ISO timestamp of the latest real user-authored message, when known. */
	lastUserMessageAt?: string;
	/** ISO timestamp of human direction or deliberate same-project orchestrator direction. */
	lastInteractionAt?: string;
	replyAt?: string;
	/** The reply position any of the person's devices last read up to. */
	readAt?: string;
	unread?: boolean;
	/** One plain line of the newest transcript text: the agent's latest reply, or the prompt before one. */
	latestMessage?: string;
	isPinned?: boolean;
	pinnedAt?: string;
	/** Raw agent lifecycle activity from the daemon. */
	activity?: SessionActivity;
	/**
	 * Live preview target set by the daemon (via `ao preview`) and streamed over
	 * CDC. When non-empty, the browser panel opens and navigates here.
	 */
	previewUrl?: string;
	/**
	 * Monotonic counter the daemon bumps on every `ao preview` call (even when
	 * previewUrl is unchanged), so the browser panel can re-navigate / refresh on
	 * a repeated preview of the same target.
	 */
	previewRevision?: number;
	/** The session's git diff against its base, when known. */
	changedFiles?: ChangedFile[];
	/** Pre-filled commit subject for the Git rail, when known. */
	commitMessage?: string;
	/**
	 * The session's attributed pull requests. One session can own many (a stack
	 * or independent PRs); empty when none are open yet. Status aggregation is
	 * done server-side, so {@link status} already reflects all of these.
	 */
	prs: PullRequestFacts[];
	/** What kind of durable output this session has produced, when known. */
	outputType?: SessionOutputType;
	/** The deliverable requested at spawn; "artifact" for sessions started from Create artifact. */
	requestedOutput?: "artifact" | "onboarding";
	/**
	 * Files present in this session's artifact directory, when {@link outputType}
	 * is `"artifact"`. Empty/absent for sessions whose output is a PR or nothing.
	 */
	artifactFiles?: SessionArtifact[];
	/** Archiving with its artifacts deleted keeps the files the lists leave out; see {@link sessionArchiveDeletedFiles}. */
	artifactDeleteKeepsOtherFiles?: boolean;
	/** A cloud session counts artifacts whose list has not loaded yet. */
	artifactFilesPending?: boolean;
	/**
	 * Present only for sessions that run in a control-plane sandbox. Carries the
	 * org the session is scoped to so its terminal can be opened against the CP;
	 * absent for local sessions, which route through the local daemon.
	 */
	cloud?: {
		orgId: string;
		/** Reached through a share link: what this person may do comes from its grant. */
		shared?: boolean;
		/** The team a shared session reaches this person through, when it isn't shared with them directly. */
		sharedVia?: string;
		/** Set on the orchestrator of a Cloud project in Orchestrator V2: its chat shows a wake's message to the user, not the wake itself. */
		orchestratorV2?: true;
		/** The guest the session was started for, when someone the project was shared with asked for it. */
		requestedBy?: { userId: string; name: string };
		/** The control-plane user who started the session; only they share its files as public links. */
		createdByUserId?: string;
		/** Set on an AO Cloud automation run's session: it is shared only to watch, with teams and by link. */
		automationRunId?: string;
		/** The turn its coding agent stopped on at its own usage limit, while it is held with the queue behind it. */
		agentUsageLimit?: CloudCpSessionAgentUsageLimit;
		/** Maximum permission mode for Cloud turns in this session. */
		permissionMode?: "read-only" | "standard" | "trusted";
		/** The approval mode a turn sent without one runs with, from its project's settings; absent when permissionMode decides it. */
		currentApprovalMode?: string;
		sandboxProvider?: string;
		desiredState?: string;
		observedState?: string;
		/** Sandbox runtime state; "terminated" means AO stopped retrying startup. */
		runtimeState?: string;
		/** The epoch of the session's latest worker connection; absent until a worker has ever connected. */
		workerEpoch?: number;
		runtimeError?: string;
		/**
		 * Why the control plane paused the sandbox other than idling: "free_cloud_used",
		 * or "window_limit" / "weekly_limit" for the plan's usage window or week; absent otherwise.
		 */
		pausedReason?: string;
		/** With window_limit / weekly_limit, when that window or week resets. */
		pausedResetsAt?: string;
		/** With window_limit / weekly_limit and work in flight: whether it resumes on its own. */
		pausedAutoResume?: boolean;
		/**
		 * Why the worker has not started; cleared once it connects. failureOwner
		 * says whose failure it was (the compute provider, AO's worker or AO
		 * Cloud) and providerErrorCode the provider's own reason.
		 */
		startupError?: { code: string; message: string; at: string; detail?: string; failureOwner?: string; providerErrorCode?: string };
		/** Bring-your-own Coder workspace page; absent for managed compute. */
		coderWorkspaceUrl?: string;
		/** Where the session runs: AO Cloud, or one of the org's own compute connections (byo). */
		compute?: { kind: string; provider: string; connectionId?: string };
		/** The session moved to another computer and continues there; it cannot be restored. */
		movedAway?: true;
		/** Whether this person can open side chats in the session; absent from an older control plane, so none are offered. */
		sideChats?: { available: boolean; reason?: string };
	};
};

// The ids tracker intake stamps on sessions (trackerintake.CanonicalIssueID):
// "github:owner/repo#12" and "gitlab:group/sub/repo#7", with "@host" when the
// forge is not github.com or gitlab.com.
const GITHUB_ISSUE_ID = /^github:([\w.-]+\/[\w.-]+)#([1-9]\d*)(?:@([\w.-]+(?::\d+)?))?$/;
const GITLAB_ISSUE_ID = /^gitlab:([\w.-]+(?:\/[\w.-]+)+)#([1-9]\d*)(?:@([\w.-]+(?::\d+)?))?$/;

/** Resolve intake ids, full issue URLs and owner/repo#N refs; a bare number is never linked. */
export function trackerIssueLink(issueId?: string, repository?: string, provider?: "github" | "gitlab"): BoardTrackerIssue | undefined {
	if (!issueId) return undefined;
	issueId = issueId.trim();
	const github = GITHUB_ISSUE_ID.exec(issueId);
	if (github) {
		const [, repo, number, host = "github.com"] = github;
		return issueLink("github", repo, number, `https://${host}`, true);
	}
	const gitlab = GITLAB_ISSUE_ID.exec(issueId);
	if (gitlab) {
		const [, repo, number, host = "gitlab.com"] = gitlab;
		return issueLink("gitlab", repo, number, `https://${host}`, true);
	}
	const project = repository ? projectForge(repository, provider) : undefined;
	try {
		if (/^https?:\/\//.test(issueId)) {
			const url = new URL(issueId);
			if (url.username || url.password) return undefined;
			// Only a known forge, or the project's own forge, says whose issue this is.
			const forge = knownForge(url.hostname) ?? (project && project.origin === url.origin ? project.forge : undefined);
			const match = /^\/(.+?)\/(?:(-)\/)?issues\/([1-9]\d*)\/?$/.exec(url.pathname);
			if (!forge || !match || (forge === "gitlab") !== Boolean(match[2])) return undefined;
			return issueLink(forge, match[1], match[3], url.origin);
		}
	} catch {
		return undefined;
	}
	const ref = /^([\w.-]+(?:\/[\w.-]+)+)#([1-9]\d*)$/.exec(issueId);
	return ref && project ? issueLink(project.forge, ref[1], ref[2], project.origin) : undefined;
}

/** The repository path ("owner/repo", "group/sub/repo") of a git remote URL. */
export function repositoryPath(repository: string): string | undefined {
	return parseRepository(repository)?.path;
}

function parseRepository(repository: string): { url: URL; path: string } | undefined {
	try {
		const scp = /^git@([^/:]+):(.+)$/.exec(repository);
		const url = new URL(scp ? `ssh://git@${scp[1]}/${scp[2]}` : repository);
		if (!["https:", "http:", "ssh:"].includes(url.protocol) || url.search || url.hash) return undefined;
		return { url, path: url.pathname.replace(/^\/|\/$/g, "").replace(/\.git$/, "") };
	} catch {
		return undefined;
	}
}

function knownForge(hostname: string): "github" | "gitlab" | undefined {
	const host = hostname.toLowerCase();
	if (host === "github.com" || host.endsWith(".github.com") || host.endsWith(".ghe.io") || host.endsWith(".ghe.com")) return "github";
	if (host === "gitlab.com" || host === "www.gitlab.com") return "gitlab";
	return undefined;
}

function projectForge(repository: string, provider?: "github" | "gitlab"): { forge: "github" | "gitlab"; origin: string } | undefined {
	const parsed = parseRepository(repository);
	if (!parsed) return undefined;
	const { url } = parsed;
	const host = url.hostname.toLowerCase();
	const forge = knownForge(host) ?? provider;
	if (!forge) return undefined;
	if (url.protocol === "ssh:" && url.port && host !== "github.com" && host !== "gitlab.com") return undefined;
	// An SSH port says nothing about the browser's port.
	return { forge, origin: url.protocol === "ssh:" ? `https://${url.hostname}` : url.origin };
}

function issueLink(provider: "github" | "gitlab", repo: string, rawNumber: string, origin: string, intake = false): BoardTrackerIssue | undefined {
	const number = Number(rawNumber);
	const parts = repo.split("/");
	if (!Number.isSafeInteger(number) || number <= 0 || parts.length < 2 || (provider === "github" && parts.length !== 2) || parts.some((part) => !/^[\w.-]+$/.test(part) || part === "." || part === "..")) return undefined;
	try {
		const url = new URL(`/${repo}/${provider === "gitlab" ? "-/issues" : "issues"}/${number}`, origin);
		return intake ? { number, repo, url: url.href, intake } : { number, repo, url: url.href };
	} catch {
		return undefined;
	}
}

export type ProjectKind = "single_repo" | "workspace" | "scratch";

/** UI-only grouping for sessions that have no daemon project row. */
export const STANDALONE_WORKSPACE_ID = "__standalone__" as const;
export const STANDALONE_PROJECT_KIND = "standalone" as const;
/**
 * The new-chat target that starts a Cloud standalone agent: one worker session
 * with no repository, its own (POST /orgs/{orgId}/standalone-agents). It names
 * no project; the agent gets its own once created.
 */
export const CLOUD_STANDALONE_WORKSPACE_ID = "__cloud_standalone__" as const;

/** Sentinel `kind` value for projects hosted by the AO cloud control plane. */
export const CLOUD_PROJECT_KIND = "cloud" as const;

const projectKinds = new Set<ProjectKind>(["single_repo", "workspace", "scratch"]);

export function toProjectKind(kind?: string): ProjectKind | undefined {
	return projectKinds.has(kind as ProjectKind) ? (kind as ProjectKind) : undefined;
}

export type WorkspaceRepoSummary = {
	name: string;
	relativePath: string;
	repo: string;
};

// Open PRs (actionable) sort above merged/closed; ties break by number.
const prStateRank: Record<PRState, number> = { open: 0, draft: 1, merged: 2, closed: 3 };

/** A session's PRs ordered actionable-first (open, draft, merged, closed). */
export function sortedPRs(session: WorkspaceSession): PullRequestFacts[] {
	return [...session.prs].sort((a, b) => prStateRank[a.state] - prStateRank[b.state] || a.number - b.number);
}

/** PRs still in flight (open or draft). */
export function openPRs(session: WorkspaceSession): PullRequestFacts[] {
	return session.prs.filter((pr) => pr.state === "open" || pr.state === "draft");
}

export function mergedPRCount(session: WorkspaceSession): number {
	return session.prs.filter((pr) => pr.state === "merged").length;
}

/** The highest-priority PR for compact one-line surfaces (board card, sidebar). */
export function primaryPR(session: WorkspaceSession): PullRequestFacts | undefined {
	return sortedPRs(session)[0];
}

/** Every artifact file of a session whose output includes artifacts, listed or not, newest first. */
export function sessionArtifacts(session: WorkspaceSession): SessionArtifact[] {
	if (session.outputType !== "artifact" && session.outputType !== "pr_artifact") return [];
	return [...(session.artifactFiles ?? [])].sort(
		(a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.path.localeCompare(b.path),
	);
}

/**
 * The session's artifacts as the artifact lists show them. Use
 * {@link sessionArtifacts} for anything that needs every file, such as a count
 * of what a delete removes.
 */
export function sessionDeliverables(session: WorkspaceSession): Deliverable<SessionArtifact>[] {
	return deliverableArtifacts(sessionArtifacts(session));
}

/**
 * The files archiving deletes when asked to delete the artifacts: those the
 * lists show, or every file when the session's daemon deletes the whole folder,
 * as an older one and Orchestrator Cloud do.
 */
export function sessionArchiveDeletedFiles(session: WorkspaceSession): SessionArtifact[] {
	const files = sessionArtifacts(session);
	if (!session.artifactDeleteKeepsOtherFiles) return files;
	const listed = new Set(deliverableArtifacts(files).map((artifact) => artifact.bundle?.path ?? artifact.path));
	return files.filter((file) => listed.has(bundleDirectory(file.path) ?? file.path));
}

export function isOrchestratorSession(session: Pick<WorkspaceSession, "id" | "kind">): boolean {
	return session.kind === "orchestrator" || session.id.endsWith("-orchestrator");
}

/** An orchestrator in Orchestrator V2 works out of sight: nothing says it is working, only that it is typing in its chat. */
export function worksOutOfSight(session: Pick<WorkspaceSession, "id" | "kind" | "cloud">, v2: boolean): boolean {
	return isOrchestratorSession(session) && (session.cloud ? session.cloud.orchestratorV2 === true : v2);
}

/**
 * The project's LIVE orchestrator, if any. Terminated orchestrator rows stay in
 * the session list (the daemon returns all sessions, ordered by spawn number),
 * so an earlier dead orchestrator must not shadow a live one — its zellij
 * session is deleted and attaching to it dead-ends in an instant
 * "[process exited]". No live orchestrator → undefined, so the topbar offers
 * Spawn instead of navigating to a dead session.
 */
export function findProjectOrchestrator(
	workspaces: WorkspaceSummary[],
	projectId: string,
): WorkspaceSession | undefined {
	const workspace = workspaces.find((w) => w.id === projectId);
	return newestActiveOrchestrator(workspace?.sessions ?? []);
}

export function newestActiveOrchestrator(sessions: WorkspaceSession[]): WorkspaceSession | undefined {
	const active = sessions.filter((session) => isOrchestratorSession(session) && sessionIsActive(session));
	return active.reduce<WorkspaceSession | undefined>(
		(newest, session) => (!newest || sessionNewer(session, newest) ? session : newest),
		undefined,
	);
}

/** The terminal orchestrator that a Chat one took over from, kept so its conversation can still be opened. */
export function earlierTerminalOrchestrator(sessions: WorkspaceSession[], current: WorkspaceSession): WorkspaceSession | undefined {
	if (!isOrchestratorSession(current) || current.mode !== "chat") return undefined;
	return sessions
		.filter((session) => isOrchestratorSession(session) && session.mode === "tui" && sessionNewer(current, session))
		.reduce<WorkspaceSession | undefined>((newest, session) => (!newest || sessionNewer(session, newest) ? session : newest), undefined);
}

/** The Chat orchestrator that took over from this terminal one. */
export function newerChatOrchestrator(sessions: WorkspaceSession[], current: WorkspaceSession): WorkspaceSession | undefined {
	if (!isOrchestratorSession(current) || current.mode !== "tui") return undefined;
	return sessions.find((session) => earlierTerminalOrchestrator(sessions, session)?.id === current.id);
}

function sessionNewer(a: WorkspaceSession, b: WorkspaceSession): boolean {
	const aCreated = timestamp(a.createdAt);
	const bCreated = timestamp(b.createdAt);
	if (aCreated !== bCreated) return aCreated > bCreated;
	const aUpdated = timestamp(a.updatedAt);
	const bUpdated = timestamp(b.updatedAt);
	if (aUpdated !== bUpdated) return aUpdated > bUpdated;
	return a.id > b.id;
}

function sessionRecentlyMessagedNewer(a: WorkspaceSession, b: WorkspaceSession): boolean {
	const aMessaged = sessionLastMessageTimestamp(a);
	const bMessaged = sessionLastMessageTimestamp(b);
	if (aMessaged !== bMessaged) return aMessaged > bMessaged;
	const aUpdated = timestamp(a.updatedAt);
	const bUpdated = timestamp(b.updatedAt);
	if (aUpdated !== bUpdated) return aUpdated > bUpdated;
	return a.id > b.id;
}

/** The sidebar's direction-age label and sort share the same timestamp. */
/** When the person last worked in a session, as the sidebar orders and dates it. */
export function sessionLastMessageTimestamp(session: WorkspaceSession): number {
	return (
		validTimestamp(session.lastInteractionAt) ??
		validTimestamp(session.lastUserMessageAt) ??
		(session.needsResume ? validTimestamp(session.activity?.lastActivityAt) : undefined) ??
		validTimestamp(session.createdAt) ??
		0
	);
}

function timestamp(value?: string): number {
	return validTimestamp(value) ?? 0;
}

function validTimestamp(value?: string): number | undefined {
	if (!value) return undefined;
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? undefined : parsed;
}

export function workerSessions(sessions: WorkspaceSession[]): WorkspaceSession[] {
	return sessions.filter((s) => !isOrchestratorSession(s));
}

/** Worker sessions ordered by the user's latest message (else an unopened import's source activity, else creation), newest first. */
export function sortedWorkerSessions(sessions: WorkspaceSession[]): WorkspaceSession[] {
	return workerSessions(sessions).sort((a, b) =>
		sessionRecentlyMessagedNewer(b, a) ? 1 : sessionRecentlyMessagedNewer(a, b) ? -1 : 0,
	);
}

/**
 * Whether workspace reads can succeed. The daemon reports whether it has a
 * recorded workspace: an asynchronous start publishes one partway through, a
 * failed start can keep one, and an agent-only retry reuses it. Until then
 * every workspace read answers 404 SESSION_WORKSPACE_NOT_FOUND. An older
 * daemon does not report it, so its sessions are treated as published.
 */
export function sessionWorkspaceReady(session: Pick<WorkspaceSession, "workspacePublished">): boolean {
	return session.workspacePublished !== false;
}

export function sessionIsActive(session: WorkspaceSession): boolean {
	return session.isTerminated !== true && session.status !== "terminated";
}

/**
 * Whether a live worker can be archived from its own tab, topbar shortcut, or
 * inspector: local, remote, or Cloud alike. The orchestrator goes with its
 * project, and a Cloud session shared from another organization is the
 * sharer's to archive.
 */
export function canArchiveWorkerSession(session: WorkspaceSession): boolean {
	return !isOrchestratorSession(session) && session.cloud?.shared !== true && sessionIsActive(session);
}

/**
 * Whether the agent PROCESS is gone while the session ROW is still alive —
 * Ctrl+C, `/exit`, a usage limit. Recovered with `resume-agent`, not `restore`.
 * Not `sessionIsActive`, which reports row liveness and calls this state alive.
 */
export function sessionAgentExited(session: WorkspaceSession | undefined): boolean {
	return Boolean(session && !session.needsResume && session.activity?.state === "exited" && sessionIsActive(session));
}

export function sessionNeedsAttention(session: WorkspaceSession): boolean {
	return presentationAttentionZone(session) === "action";
}

export { attentionZone, attentionZoneOrder } from "../lib/session-presentation";
export type { AttentionZone } from "../lib/session-presentation";

/**
 * How one thing reached the person: who shared it and, for a team share,
 * which team. `source` is how: a link they opened themselves, a direct
 * share, or a team (absent from a control plane from before teams, which
 * had only links).
 */
export type WorkspaceShareSource = { byName?: string; byAvatarUrl?: string; viaTeamName?: string; grantId?: string; source?: "link" | "direct" | "team" };

/**
 * A cloud project someone in another organization shared with this person:
 * who shared the project itself (when they did), and each session shared on
 * its own. Roles come from each session's live state.
 */
export type WorkspaceShare = WorkspaceShareSource & {
	/** Set when the whole project is shared, not only some of its sessions. */
	wholeProject?: WorkspaceShareSource;
	sessions?: Record<string, WorkspaceShareSource>;
};

export type WorkspaceSummary = {
	id: string;
	cloudOrgId?: string;
	/**
	 * Set on a cloud project someone in another organization shared with this
	 * person. It carries no role: each shared session has its own grant, which
	 * the session's live state reports.
	 */
	shared?: WorkspaceShare;
	/** Installation ID of the daemon that owns this project; absent for local and Cloud. */
	hostId?: string;
	name: string;
	/**
	 * Discriminator for where the project lives. Local projects carry the
	 * daemon's ProjectKind (or undefined for older daemons); projects hosted by
	 * the AO cloud control plane carry CLOUD_PROJECT_KIND — branch on
	 * `kind === CLOUD_PROJECT_KIND`.
	 */
	kind?: ProjectKind | typeof CLOUD_PROJECT_KIND | typeof STANDALONE_PROJECT_KIND;
	/**
	 * "workspace" on a cloud project laid out like a local workspace: every
	 * repository (workspaceRepos) side by side in one folder.
	 */
	cloudLayout?: "workspace";
	/**
	 * Set on a Cloud standalone agent's project: it holds that one agent, which
	 * the Scratchpad lists beside local standalone sessions, and is not shown
	 * as a project.
	 */
	standaloneAgent?: boolean;
	/** Local checkout path; empty string for cloud projects (no local folder). */
	path: string;
	/** Identifies the repository across machines; absent for workspace, scratch and Cloud projects. */
	repoKey?: string;
	currentRepoKey?: string;
	intakeMovePending?: boolean;
	/** The repository URL: a Cloud project's main repository, or a local checkout's origin for cloning it elsewhere. */
	repo?: string;
	folderMissing?: boolean;
	/** Automatic starts (tracker intake, schedules) the daemon paused after repeated identical failures. */
	autoSpawnPauses?: import("../hooks/useAutoSpawnPauseNotice").AutoSpawnPause[];
	/** How Orchestrator V2 shows the project; absent from daemons that predate V2. */
	identity?: import("../../api/schema").components["schemas"]["OrchestratorIdentityView"];
	/** A Cloud project's own mode, the same for everyone in it; absent from control planes without one. */
	cloudOrchestratorMode?: "v1" | "v2";
	/** Who made a Cloud project (a control-plane user id); absent from control planes that do not say. */
	cloudCreatedByUserId?: string;
	/** A Cloud orchestrator only its owner lists, so it is the signed-in person's. */
	cloudPrivateOrchestrator?: boolean;
	/** The project's folder is one Orchestrator owns (a V2-made orchestrator's): it holds only Orchestrator's own files, never a repo. */
	rootManaged?: boolean;
	workspaceRepos?: WorkspaceRepoSummary[];
	type?: "main" | "worktree";
	orchestratorAgent?: AgentProvider;
	accentColor?: string;
	diff?: {
		additions: number;
		deletions: number;
	};
	sessions: WorkspaceSession[];
};

/**
 * Whether the workspace is the Scratchpad's rather than a project: the local
 * group of standalone sessions, or a Cloud standalone agent's project. Neither
 * has an orchestrator, a board, or project settings.
 */
export function isScratchpadWorkspace(workspace: Pick<WorkspaceSummary, "kind" | "standaloneAgent"> | undefined): boolean {
	return workspace?.kind === STANDALONE_PROJECT_KIND || workspace?.standaloneAgent === true;
}

/**
 * A project V2 shows as a bot: a local or self-hosted one whose daemon knows
 * bots, or a cloud one whose control plane offers orchestrators, as long as
 * its orchestrator agent can run in Chat. A project on an agent with no Chat
 * UI, a standalone agent and a project shared from another organization stay
 * as they are.
 */
export function isProjectBotWorkspace(workspace: Pick<WorkspaceSummary, "identity" | "kind" | "standaloneAgent" | "shared" | "cloudOrchestratorMode">): boolean {
	return Boolean(workspace.identity) && workspace.identity?.chatUnsupported !== true && !isScratchpadWorkspace(workspace) && !workspace.standaloneAgent
		&& (!workspace.shared || isGuestOrchestrator(workspace));
}

export function isWorkerTarget(session: WorkspaceSession | undefined, projects: readonly WorkspaceSummary[]): boolean {
	if (!session || isOrchestratorSession(session) || session.workspaceId === STANDALONE_WORKSPACE_ID) return false;
	const project = sessionProject(session, projects);
	if (isScratchpadWorkspace(project)) return false;
	if (project && isProjectBotWorkspace(project)) return true;
	return parentOrchestratorProject(session, projects) !== undefined;
}

export function sessionProject(session: WorkspaceSession, projects: readonly WorkspaceSummary[]): WorkspaceSummary | undefined {
	return projects.find((candidate) => candidate.id === session.workspaceId && sameSource(session, candidate));
}

function sameSource(session: WorkspaceSession, project: WorkspaceSummary): boolean {
	return (project.kind === CLOUD_PROJECT_KIND) === Boolean(session.cloud) && project.hostId === session.hostId;
}

/** The project whose orchestrator started this session, which can be another than the session's own. */
export function parentOrchestratorProject(session: WorkspaceSession | undefined, projects: readonly WorkspaceSummary[]): WorkspaceSummary | undefined {
	if (!session?.parentSessionId || isOrchestratorSession(session)) return undefined;
	const candidates = projects.filter((project) => sameSource(session, project) && isProjectBotWorkspace(project));
	const listed = candidates.find((project) => project.sessions.some((parent) => parent.id === session.parentSessionId && isOrchestratorSession(parent)));
	// Cloud lists only its newest sessions, but keeps a parent in its worker's project.
	return listed ?? (session.cloud ? candidates.find((project) => project.id === session.workspaceId) : undefined);
}

/**
 * A whole Cloud project shared from another organization that its creator
 * switched to V2: the guest sees that orchestrator and talks to it, but can't
 * start or change it. Single shared sessions stay in their project's list.
 */
export function isGuestOrchestrator(workspace: Pick<WorkspaceSummary, "shared" | "cloudOrchestratorMode">): boolean {
	return Boolean(workspace.shared?.wholeProject) && workspace.cloudOrchestratorMode === "v2";
}

/**
 * The workspaces the Scratchpad lists: the local standalone sessions and the
 * person's own Cloud standalone agents. A standalone agent someone shared with
 * them stays with the other shared projects.
 */
export function ownScratchpadWorkspaces(workspaces: readonly WorkspaceSummary[]): WorkspaceSummary[] {
	return workspaces.filter((workspace) =>
		workspace.kind === STANDALONE_PROJECT_KIND || (workspace.standaloneAgent === true && !workspace.shared));
}

export function hasConfiguredOrchestratorAgent(
	workspace: Pick<WorkspaceSummary, "orchestratorAgent"> | undefined,
): boolean {
	return Boolean(workspace?.orchestratorAgent);
}

/**
 * Whether the project's orchestrator agent setting changed after the running
 * orchestrator's agent was chosen, and the orchestrator is not on the new
 * agent. Like a worker, an orchestrator may run another agent than the
 * project's setting: a spawn can pick one and switching agents picks another,
 * so the running agent alone is never drift. Without a record of the setting
 * at that choice (sessions from before it was kept) nothing is reported.
 */
export function orchestratorAgentSettingChanged(
	workspace: Pick<WorkspaceSummary, "orchestratorAgent">,
	orchestrator?: Pick<WorkspaceSession, "provider" | "roleAgent">,
): boolean {
	const configured = workspace.orchestratorAgent;
	if (!orchestrator?.roleAgent || !configured) return false;
	return orchestrator.roleAgent !== configured && orchestrator.provider !== configured && otherOpenCode(orchestrator.provider) !== configured;
}

export type OrchestratorHealth =
	| { state: "ok" }
	| { state: "restarting"; message: string }
	| { state: "agent_setting_changed"; message: string }
	| { state: "missing"; message: string }
	| { state: "duplicates"; message: string };

export function orchestratorHealth(workspace: WorkspaceSummary, restarting = false): OrchestratorHealth {
	if (restarting) {
		return {
			state: "restarting",
			message: "Restarting orchestrator. New tasks wait until the replacement is ready.",
		};
	}
	const active = workspace.sessions.filter((session) => isOrchestratorSession(session) && sessionIsActive(session));
	if (active.length > 1) {
		return {
			state: "duplicates",
			message:
				"Multiple orchestrators are active. The newest one is used; stale ones will be cleaned up on daemon reconcile.",
		};
	}
	const orchestrator = newestActiveOrchestrator(workspace.sessions);
	if (!orchestrator) {
		return { state: "missing", message: "No orchestrator is running for this project." };
	}
	if (workspace.orchestratorAgent && orchestratorAgentSettingChanged(workspace, orchestrator)) {
		return {
			state: "agent_setting_changed",
			message: `This project's orchestrator agent is now ${agentLabel(workspace.orchestratorAgent)}. The running orchestrator stays on ${agentLabel(orchestrator.provider)}; a restart starts a new one on ${agentLabel(workspace.orchestratorAgent)}.`,
		};
	}
	return { state: "ok" };
}

export function toAgentProvider(provider?: string): AgentProvider {
	if (provider === "fake") return provider;
	return AGENT_OPTIONS.find((candidate) => candidate === provider) ?? "codex";
}

export type NextSessionNavigation =
	| { target: "session"; sessionId: string }
	| { target: "project" };

/**
 * The sessions an archive takes: the session itself, and with
 * `archivesDescendants` every session under it, through archived ones too, as
 * the daemon walks them. `sessions` is one project's: the daemon settles only
 * the archived session's own project.
 */
export function sessionsArchivedWith(sessions: readonly WorkspaceSession[], id: string, archivesDescendants: boolean): Set<string> {
	const gone = new Set([id]);
	for (let grew = archivesDescendants; grew;) {
		grew = false;
		for (const s of sessions) {
			if (s.parentSessionId && gone.has(s.parentSessionId) && !gone.has(s.id)) {
				gone.add(s.id);
				grew = true;
			}
		}
	}
	return gone;
}

/**
 * Resolves where to navigate after an active session is killed.
 * Prioritizes:
 * 1. Adjacent remaining worker session (previous if available, else first remaining).
 * 2. Active non-terminated orchestrator if no worker sessions remain.
 * 3. Project board if no alive sessions remain.
 * With `archivesDescendants`, the sessions it started go with it and are
 * skipped too.
 */
export function resolveNextNavigationAfterSessionKill(
	workspace: WorkspaceSummary | undefined,
	killedSessionId: string,
	sessionsInDisplayOrder?: WorkspaceSession[],
	archivesDescendants = false,
): NextSessionNavigation {
	if (!workspace) return { target: "project" };

	const gone = sessionsArchivedWith(workspace.sessions, killedSessionId, archivesDescendants);
	const workerList = (sessionsInDisplayOrder ?? sortedWorkerSessions(workspace.sessions)).filter(
		(s) => s.isTerminated !== true,
	);
	const currentIndex = workerList.findIndex((s) => s.id === killedSessionId);
	const previous = workerList.slice(0, Math.max(currentIndex, 0)).findLast((s) => !gone.has(s.id));
	const nextSession = previous ?? workerList.find((s) => !gone.has(s.id));
	if (nextSession) return { target: "session", sessionId: nextSession.id };

	const orchestrator = newestActiveOrchestrator(workspace.sessions);
	if (orchestrator && orchestrator.id !== killedSessionId && orchestrator.isTerminated !== true) {
		return { target: "session", sessionId: orchestrator.id };
	}

	return { target: "project" };
}

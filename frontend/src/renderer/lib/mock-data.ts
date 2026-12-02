import type { CloudCpSessionChild } from "./cloud-cp";
import type { PRState, PullRequestFacts, WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { noPRDetails } from "./pr-display";
import type { ShellTerminal } from "../hooks/useShellTerminals";

const now = new Date().toISOString();
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000).toISOString();
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
const previewAuthorAvatarUrl = `data:image/svg+xml,${encodeURIComponent(
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" rx="20" fill="#24292f"/><circle cx="20" cy="16" r="7" fill="#fff"/><path d="M8 36c1-8 6-12 12-12s11 4 12 12" fill="#fff"/></svg>',
)}`;

const demoPr = (
	number: number,
	state: PRState,
	ci: PullRequestFacts["ci"] = "passing",
	review: PullRequestFacts["review"] = "none",
	mergeability: PullRequestFacts["mergeability"] = "mergeable",
): PullRequestFacts => ({
	url: `https://github.com/Untrivial-ai/agent-orchestrator/pull/${number}`,
	number,
	state,
	ci,
	review,
	mergeability,
	reviewComments: review === "changes_requested",
	updatedAt: now,
});

// Standalone shell terminals for the browser-preview build. The real ones need
// a daemon to spawn a PTY, so the preview shows representative tabs instead —
// enough to exercise the tab strip's layout, selection, and close control.
export const mockShellTerminals: ShellTerminal[] = [
	{
		handleId: "shellterm-demo-1",
		projectId: "ao-demo",
		workingDir: "/Users/demo/Projects/ao-demo",
		title: "ao-demo",
		createdAt: now,
	},
];

export const mockWorkspaces: WorkspaceSummary[] = [
	{
		id: "ao-demo",
		name: "ao-demo",
		path: "/demo/ao-demo",
		type: "main",
		orchestratorAgent: "codex",
		accentColor: "var(--color-project-accent-mint)",
		sessions: [
			{
				id: "ao-demo-orchestrator",
				terminalHandleId: "ao-demo-orchestrator/terminal_0",
				workspaceId: "ao-demo",
				workspaceName: "ao-demo",
				title: "Project orchestrator",
				provider: "codex",
				kind: "orchestrator",
				branch: "main",
				status: "working",
				kanbanColumn: "building",
				displayStatus: "Working",
				createdAt: hoursAgo(6),
				updatedAt: minutesAgo(3),
				activity: { state: "active", lastActivityAt: minutesAgo(3) },
				prs: [],
			},
			{
				id: "demo-working",
				terminalHandleId: "demo-working/terminal_0",
				parentSessionId: "demo-needs-input",
				workspaceId: "ao-demo",
				workspaceName: "ao-demo",
				title: "Build screenshot-ready dashboard data",
				provider: "cursor",
				branch: "demo/dashboard-screenshot",
				status: "working",
				kanbanColumn: "building",
				displayStatus: "Working",
				createdAt: hoursAgo(3),
				updatedAt: minutesAgo(2),
				activity: { state: "active", lastActivityAt: minutesAgo(2) },
				changedFiles: [
					{ path: "frontend/src/renderer/lib/mock-data.ts", additions: 156, deletions: 22 },
					{ path: "docs/readme.md", additions: 18, deletions: 4 },
				],
				commitMessage: "prepare readme screenshot data",
				prs: [],
			},
			{
				id: "demo-needs-input",
				terminalHandleId: "demo-needs-input/terminal_0",
				parentSessionId: "ao-demo-orchestrator",
				workspaceId: "ao-demo",
				workspaceName: "ao-demo",
				title: "Resolve reviewer feedback on terminal polish",
				provider: "claude-code",
				branch: "demo/terminal-polish",
				status: "changes_requested",
				kanbanColumn: "validating",
				displayStatus: "Addressing comments",
				createdAt: hoursAgo(5),
				updatedAt: minutesAgo(18),
				activity: { state: "waiting_input", lastActivityAt: minutesAgo(18) },
				changedFiles: [
					{ path: "frontend/src/renderer/components/TerminalPane.tsx", additions: 41, deletions: 9 },
					{ path: "frontend/src/renderer/styles.css", additions: 27, deletions: 3 },
				],
				commitMessage: "polish terminal screenshots",
				prs: [demoPr(318, "open", "passing", "changes_requested")],
			},
			{
				id: "demo-review-stack",
				terminalHandleId: "demo-review-stack/terminal_0",
				workspaceId: "ao-demo",
				workspaceName: "ao-demo",
				title: "Review stacked browser preview flow",
				provider: "copilot",
				branch: "demo/browser-preview-stack",
				status: "review_pending",
				kanbanColumn: "needs_review",
				displayStatus: "Awaiting review",
				issueId: "github:4479",
				createdAt: hoursAgo(7),
				updatedAt: minutesAgo(7),
				activity: { state: "idle", lastActivityAt: minutesAgo(7) },
				previewUrl: "http://localhost:5173",
				previewRevision: 4,
				changedFiles: [
					{ path: "frontend/src/renderer/components/BrowserPanel.tsx", additions: 52, deletions: 11 },
					{ path: "frontend/src/renderer/hooks/useBrowserView.ts", additions: 33, deletions: 6 },
					{ path: "docs/assets/readme/browser-preview.png", additions: 1, deletions: 0 },
				],
				commitMessage: "wire readme browser preview",
				prs: [
					demoPr(319, "open", "passing", "none"),
					demoPr(320, "open", "pending", "none", "unknown"),
					demoPr(321, "draft", "pending", "none", "unknown"),
				],
			},
			{
				id: "demo-in-review",
				terminalHandleId: "demo-in-review/terminal_0",
				parentSessionId: "ao-demo-orchestrator",
				workspaceId: "ao-demo",
				workspaceName: "ao-demo",
				title: "Wait for CI on project settings copy",
				provider: "opencode",
				branch: "demo/project-settings-copy",
				status: "review_pending",
				kanbanColumn: "needs_review",
				displayStatus: "Awaiting review",
				createdAt: hoursAgo(4),
				updatedAt: minutesAgo(31),
				activity: { state: "idle", lastActivityAt: minutesAgo(31) },
				prs: [demoPr(322, "open", "pending", "none", "unknown")],
			},
			{
				id: "demo-ready",
				terminalHandleId: "demo-ready/terminal_0",
				workspaceId: "ao-demo",
				workspaceName: "ao-demo",
				title: "Merge README screenshot asset update",
				provider: "aider",
				branch: "demo/readme-assets",
				status: "mergeable",
				kanbanColumn: "ready",
				displayStatus: "Mergeable",
				createdAt: hoursAgo(9),
				updatedAt: minutesAgo(5),
				activity: { state: "idle", lastActivityAt: minutesAgo(5) },
				changedFiles: [
					{ path: "docs/assets/readme/dashboard.png", additions: 1, deletions: 0 },
					{ path: "docs/assets/readme/session-terminal.png", additions: 1, deletions: 0 },
				],
				prs: [demoPr(323, "open", "passing", "approved")],
			},
			{
				id: "demo-ci-failed",
				terminalHandleId: "demo-ci-failed/terminal_0",
				workspaceId: "ao-demo",
				workspaceName: "ao-demo",
				title: "Fix flaky NewTaskDialog smoke test",
				provider: "grok",
				branch: "demo/new-task-flake",
				status: "ci_failed",
				kanbanColumn: "validating",
				displayStatus: "Fixing CI failures",
				autoInjectCI: true,
				createdAt: hoursAgo(8),
				updatedAt: minutesAgo(46),
				activity: { state: "idle", lastActivityAt: minutesAgo(46) },
				prs: [demoPr(324, "open", "failing", "none")],
			},
		],
	},
	{
		id: "docs-site",
		name: "docs-site",
		path: "/demo/docs-site",
		type: "main",
		orchestratorAgent: "claude-code",
		accentColor: "var(--color-project-accent-sky)",
		sessions: [
			{
				id: "docs-installation",
				terminalHandleId: "docs-installation/terminal_0",
				workspaceId: "docs-site",
				workspaceName: "docs-site",
				title: "Tighten installation guide",
				provider: "claude-code",
				branch: "demo/install-docs",
				status: "working",
				kanbanColumn: "building",
				displayStatus: "Working",
				createdAt: hoursAgo(2),
				updatedAt: minutesAgo(13),
				activity: { state: "active", lastActivityAt: minutesAgo(13) },
				prs: [],
			},
			{
				id: "docs-ready",
				terminalHandleId: "docs-ready/terminal_0",
				workspaceId: "docs-site",
				workspaceName: "docs-site",
				title: "Publish troubleshooting section",
				provider: "codex",
				branch: "demo/troubleshooting",
				status: "approved",
				kanbanColumn: "ready",
				displayStatus: "Approved",
				createdAt: hoursAgo(12),
				updatedAt: minutesAgo(22),
				activity: { state: "idle", lastActivityAt: minutesAgo(22) },
				prs: [demoPr(411, "open", "passing", "approved")],
			},
		],
	},
];

const v2Worker = (
	workspace: Pick<WorkspaceSummary, "id" | "name">,
	session: Omit<WorkspaceSession, "workspaceId" | "workspaceName" | "kind" | "mode" | "parentSessionId" | "terminalHandleId" | "provider"> &
		Partial<Pick<WorkspaceSession, "provider">>,
): WorkspaceSession => ({
	provider: "claude-code",
	...session,
	workspaceId: workspace.id,
	workspaceName: workspace.name,
	kind: "worker",
	mode: "chat",
	parentSessionId: `${workspace.id}-orchestrator`,
	terminalHandleId: `${session.id}/terminal_0`,
	lastInteractionAt: session.lastInteractionAt ?? session.updatedAt,
});

const v2Home = (
	workspace: Pick<WorkspaceSummary, "id" | "name">,
	session: Pick<WorkspaceSession, "title" | "status" | "activity" | "updatedAt" | "lastUserMessageAt">,
): WorkspaceSession => ({
	...session,
	id: `${workspace.id}-orchestrator`,
	terminalHandleId: `${workspace.id}-orchestrator/terminal_0`,
	workspaceId: workspace.id,
	workspaceName: workspace.name,
	provider: "claude-code",
	kind: "orchestrator",
	mode: "chat",
	branch: "main",
	createdAt: hoursAgo(30),
	prs: [],
});

const webApp = { id: "web-app", name: "web-app" };
const docsSite = { id: "docs-site", name: "docs-site" };

// Orchestrator V2 sample for `npm run web:preview -- --sample v2`: two bots, and
// one worker per worker-card state. scripts/web-preview-bridge.mjs serves their
// chats, keyed by these session ids.
export const mockV2Workspaces: WorkspaceSummary[] = [
	{
		...webApp,
		path: "/demo/web-app",
		type: "main",
		orchestratorAgent: "claude-code",
		identity: { name: "Atlas", color: "violet", nameSet: true, setUp: true, objective: "Ship the web app's Q1 roadmap" },
		sessions: [
			v2Home(webApp, {
				title: "Atlas",
				status: "working",
				activity: { state: "active", lastActivityAt: minutesAgo(1) },
				updatedAt: minutesAgo(1),
				lastUserMessageAt: minutesAgo(2),
			}),
			v2Worker(webApp, {
				id: "wa-working",
				title: "Add a dark mode toggle to Settings",
				branch: "atlas/dark-mode-toggle",
				status: "working",
				displayStatus: "Working",
				activity: { state: "active", lastActivityAt: minutesAgo(1) },
				createdAt: minutesAgo(40),
				updatedAt: minutesAgo(1),
				prs: [],
			}),
			v2Worker(webApp, {
				id: "wa-needs-input",
				title: "Pick a chart library for the usage page",
				branch: "atlas/usage-charts",
				status: "needs_input",
				displayStatus: "Needs input",
				activity: { state: "waiting_input", lastActivityAt: minutesAgo(5) },
				createdAt: hoursAgo(2),
				updatedAt: minutesAgo(5),
				prs: [],
			}),
			v2Worker(webApp, {
				id: "wa-ci-failed",
				title: "Fix the flaky login end-to-end test",
				branch: "atlas/login-e2e",
				status: "ci_failed",
				displayStatus: "CI failing",
				activity: { state: "idle", lastActivityAt: minutesAgo(9) },
				createdAt: hoursAgo(5),
				updatedAt: minutesAgo(9),
				prs: [demoPr(512, "open", "failing")],
			}),
			v2Worker(webApp, {
				id: "wa-starting",
				title: "Write the onboarding checklist",
				status: "working",
				displayStatus: "Working",
				provisionState: "provisioning",
				activity: { state: "active", lastActivityAt: minutesAgo(1) },
				createdAt: minutesAgo(1),
				updatedAt: minutesAgo(1),
				prs: [],
			}),
			v2Worker(webApp, {
				id: "wa-in-review",
				title: "Paginate the sessions API",
				branch: "atlas/sessions-pagination",
				status: "review_pending",
				displayStatus: "Awaiting review",
				kanbanColumn: "needs_review",
				activity: { state: "idle", lastActivityAt: minutesAgo(48) },
				createdAt: hoursAgo(6),
				updatedAt: minutesAgo(48),
				prs: [demoPr(509, "open", "passing", "pending")],
			}),
			v2Worker(webApp, {
				id: "wa-ready",
				title: "Upgrade React Router to v7",
				branch: "atlas/react-router-7",
				status: "mergeable",
				displayStatus: "Mergeable",
				activity: { state: "idle", lastActivityAt: hoursAgo(2) },
				createdAt: hoursAgo(9),
				updatedAt: hoursAgo(2),
				prs: [demoPr(504, "open", "passing", "approved")],
			}),
			v2Worker(webApp, {
				id: "wa-merged",
				title: "Remove the legacy feature flags",
				branch: "atlas/drop-legacy-flags",
				status: "merged",
				displayStatus: "Merged",
				activity: { state: "idle", lastActivityAt: hoursAgo(3) },
				createdAt: hoursAgo(20),
				updatedAt: hoursAgo(3),
				prs: [demoPr(498, "merged", "passing", "approved")],
			}),
			v2Worker(webApp, {
				id: "wa-idle",
				title: "Audit the bundle size",
				status: "idle",
				displayStatus: "Idle",
				activity: { state: "idle", lastActivityAt: hoursAgo(4) },
				createdAt: hoursAgo(8),
				updatedAt: hoursAgo(4),
				prs: [],
			}),
			v2Worker(webApp, {
				id: "wa-checking",
				title: "Profile the board's first render",
				status: "working",
				displayStatus: "Working",
				statusReadiness: "checking",
				activity: { state: "idle", lastActivityAt: hoursAgo(5) },
				createdAt: hoursAgo(7),
				updatedAt: hoursAgo(5),
				prs: [],
			}),
			v2Worker(webApp, {
				id: "wa-no-signal",
				title: "Translate the settings page",
				provider: "codex",
				status: "no_signal",
				displayStatus: "No signal",
				activity: { state: "unknown", lastActivityAt: hoursAgo(6) },
				createdAt: hoursAgo(10),
				updatedAt: hoursAgo(6),
				prs: [],
			}),
			v2Worker(webApp, {
				id: "wa-start-failed",
				title: "Add Storybook stories for Button",
				provider: "codex",
				status: "exited",
				displayStatus: "Exited",
				provisionState: "failed",
				provisionError: "The agent's CLI was not found on PATH.",
				createdAt: hoursAgo(7),
				updatedAt: hoursAgo(7),
				prs: [],
			}),
			v2Worker(webApp, {
				id: "wa-exited",
				title: "Migrate the CSS tokens",
				status: "exited",
				displayStatus: "Exited",
				activity: { state: "exited", lastActivityAt: hoursAgo(8) },
				createdAt: hoursAgo(12),
				updatedAt: hoursAgo(8),
				prs: [],
			}),
			v2Worker(webApp, {
				id: "wa-terminated",
				title: "Spike: server-side rendering",
				status: "terminated",
				displayStatus: "Terminated",
				isTerminated: true,
				kanbanColumn: "archive",
				activity: { state: "exited", lastActivityAt: hoursAgo(22) },
				createdAt: hoursAgo(26),
				updatedAt: hoursAgo(22),
				prs: [],
			}),
		],
	},
	{
		...docsSite,
		path: "/demo/docs-site",
		type: "main",
		orchestratorAgent: "claude-code",
		identity: { name: "Nova", color: "teal", nameSet: true, setUp: true, objective: "Keep the public docs current" },
		sessions: [
			v2Home(docsSite, {
				title: "Nova",
				status: "idle",
				activity: { state: "idle", lastActivityAt: minutesAgo(6) },
				updatedAt: minutesAgo(6),
				lastUserMessageAt: hoursAgo(1),
			}),
			v2Worker(docsSite, {
				id: "dc-working",
				title: "Document the web preview's --stop flag",
				branch: "nova/web-preview-stop",
				status: "working",
				displayStatus: "Working",
				activity: { state: "active", lastActivityAt: minutesAgo(3) },
				createdAt: minutesAgo(50),
				updatedAt: minutesAgo(3),
				prs: [],
			}),
			v2Worker(docsSite, {
				id: "dc-ready",
				title: "Fix broken links in the CLI guide",
				branch: "nova/cli-links",
				status: "approved",
				displayStatus: "Approved",
				activity: { state: "idle", lastActivityAt: hoursAgo(1) },
				createdAt: hoursAgo(3),
				updatedAt: hoursAgo(1),
				prs: [demoPr(77, "open", "passing", "approved")],
			}),
		],
	},
];

const prSummary = (sessionId: string, number: number, overrides: Partial<SessionPRSummary> = {}): SessionPRSummary => {
	const session = mockWorkspaces.flatMap((workspace) => workspace.sessions).find((item) => item.id === sessionId);
	const facts = session?.prs.find((item) => item.number === number);
	const url = facts?.url ?? `https://github.com/Untrivial-ai/agent-orchestrator/pull/${number}`;
	return {
		...noPRDetails(),
		url,
		htmlUrl: url,
		number,
		title: session?.title ?? `PR #${number}`,
		state: facts?.state ?? "open",
		provider: "github",
		repo: "Untrivial-ai/agent-orchestrator",
		author: "octocat",
		authorAvatarUrl: previewAuthorAvatarUrl,
		sourceBranch: session?.branch ?? "",
		targetBranch: "main",
		headSha: `preview-${number}`,
		additions: 42,
		deletions: 8,
		changedFiles: 3,
		ci: {
			autoInjectCI: true,
			checks: [],
			state: facts?.ci === "failing" ? "failing" : facts?.ci === "pending" ? "pending" : "passing",
			failingChecks: [],
		},
		review: {
			decision:
				facts?.review === "changes_requested"
					? "changes_requested"
					: facts?.review === "approved"
						? "approved"
						: "none",
			hasUnresolvedHumanComments: facts?.reviewComments ?? false,
			unresolvedBy: [],
		},
		mergeability: {
			state:
				facts?.mergeability === "conflicting"
					? "conflicting"
					: facts?.mergeability === "blocked"
						? "blocked"
						: facts?.mergeability === "unstable"
							? "unstable"
							: facts?.mergeability === "unknown"
								? "unknown"
								: "mergeable",
			reasons: [],
			prUrl: url,
			conflictFiles: [],
		},
		createdAt: facts?.updatedAt ?? now,
		stateChangedAt: facts?.updatedAt ?? now,
		updatedAt: facts?.updatedAt ?? now,
		observedAt: facts?.updatedAt ?? now,
		ciObservedAt: facts?.updatedAt ?? now,
		reviewObservedAt: facts?.updatedAt ?? now,
		...overrides,
	};
};

export const mockSessionScmSummaries: Record<string, SessionPRSummary[]> = {
	"demo-ci-failed": [
		prSummary("demo-ci-failed", 324, {
			ci: {
				autoInjectCI: false,
				checks: [],
				state: "failing",
				failingChecks: [
					{
						name: "renderer smoke",
						status: "failed",
						conclusion: "failure",
						url: "https://github.com/Untrivial-ai/agent-orchestrator/actions/runs/4486001/job/1",
					},
				],
			},
		}),
	],
	// Carries human + bot PR reviews and an unresolved thread, so the Reviews
	// tab's Pull request pane has something to show in the browser preview.
	"demo-needs-input": [
		prSummary("demo-needs-input", 318, {
			authorAvatarUrl: undefined,
			changedFiles: 2,
			additions: 68,
			deletions: 12,
			review: {
				decision: "changes_requested",
				hasUnresolvedHumanComments: true,
				reviews: [
					{
						reviewerId: "prateek",
						autoInjectReview: true,
						verdict: "changes_requested",
						submittedAt: minutesAgo(18),
						reviewUrl: "https://github.com/Untrivial-ai/agent-orchestrator/pull/318#pullrequestreview-3101",
						body: "The activity sample is **tighter**, but the toolbar density change needs a second look before this lands.\n\n- Check compact spacing\n- Keep button labels readable",
					},
					{
						reviewerId: "codex",
						autoInjectReview: true,
						isBot: true,
						verdict: "approved",
						submittedAt: minutesAgo(15),
						reviewUrl: "https://github.com/Untrivial-ai/agent-orchestrator/pull/318#pullrequestreview-3102",
						body: "No issues found in the terminal pane changes.",
					},
					{
						reviewerId: "aditi",
						autoInjectReview: true,
						verdict: "none",
						submittedAt: minutesAgo(12),
						reviewUrl: "https://github.com/acme-inc/ao-demo/pull/318#pullrequestreview-3103",
						body: "The compact review layout reads well. One non-blocking spacing note remains for a later pass.",
					},
				],
				unresolvedBy: [
					{
						reviewerId: "prateek",
						count: 2,
						reviewUrl: "https://github.com/Untrivial-ai/agent-orchestrator/pull/318#pullrequestreview-3101",
						// Two comments, two separate threads — resolving addresses threads.
						links: [
							{ reviewId: "31801", file: "frontend/src/renderer/components/TerminalPane.tsx", line: 84, body: "The reviewer terminal header wraps awkwardly at this width. Please keep the role label and controls on one line.", autoInjectReview: true },
							{ file: "frontend/src/renderer/styles.css", line: 219, body: "This spacing token makes the review controls look larger than the rest of the inspector controls.", autoInjectReview: true },
						],
					},
				],
				resolvedBy: [
					{
						reviewerId: "prateek",
						count: 1,
						reviewUrl: "https://github.com/acme-inc/ao-demo/pull/318#pullrequestreview-31801",
						links: [
							{ reviewId: "31801", file: "frontend/src/renderer/components/TerminalPane.tsx", line: 62, body: "This earlier toolbar alignment comment has been resolved.", autoInjectReview: true },
						],
					},
				],
			},
		}),
	],
	"demo-review-stack": [
		prSummary("demo-review-stack", 321, {
			state: "merged",
			createdAt: hoursAgo(2),
			stateChangedAt: hoursAgo(2),
			review: {
				decision: "changes_requested",
				hasUnresolvedHumanComments: true,
				reviews: [
					{ reviewerId: "vickyshaw29", autoInjectReview: false, verdict: "changes_requested", submittedAt: hoursAgo(1), reviewUrl: "https://github.com/Untrivial-ai/agent-orchestrator/pull/321#review-1", body: "Please address the browser preview comments before merge." },
					{ reviewerId: "Prasad-D-Ware", autoInjectReview: false, verdict: "approved", submittedAt: hoursAgo(1), reviewUrl: "https://github.com/Untrivial-ai/agent-orchestrator/pull/321#review-2", body: "The preview flow looks good overall." },
				],
				unresolvedBy: [{ reviewerId: "vickyshaw29", count: 3, reviewUrl: "https://github.com/Untrivial-ai/agent-orchestrator/pull/321#review-1", links: [] }],
			},
		}),
		prSummary("demo-review-stack", 319, {
			createdAt: hoursAgo(6),
			stateChangedAt: hoursAgo(5),
		}),
		prSummary("demo-review-stack", 320, {
			createdAt: hoursAgo(4),
			stateChangedAt: hoursAgo(3),
		}),
		prSummary("demo-review-stack", 317, {
			url: "https://github.com/Untrivial-ai/agent-orchestrator/pull/317",
			htmlUrl: "https://github.com/Untrivial-ai/agent-orchestrator/pull/317",
			state: "closed",
			createdAt: hoursAgo(7),
			stateChangedAt: hoursAgo(1),
			mergeability: {
				state: "mergeable",
				reasons: [],
				prUrl: "https://github.com/Untrivial-ai/agent-orchestrator/pull/317",
				conflictFiles: [],
			},
		}),
	],
	"fix-auth-timeouts": [
		prSummary("fix-auth-timeouts", 184, {
			changedFiles: 5,
			additions: 91,
			deletions: 17,
			ci: {
				autoInjectCI: true,
				checks: [],
				state: "failing",
				failingChecks: [
					{
						name: "backend / go test ./...",
						status: "failed",
						conclusion: "failure",
						url: "https://github.com/me/api-gateway/actions/runs/184001/job/1",
					},
					{
						name: "lint / golangci",
						status: "failed",
						conclusion: "failure",
						url: "https://github.com/me/api-gateway/actions/runs/184001/job/2",
					},
					{
						name: "api contract drift",
						status: "failed",
						conclusion: "failure",
						url: "https://github.com/me/api-gateway/actions/runs/184001/job/3",
					},
					{
						name: "frontend typecheck",
						status: "failed",
						conclusion: "",
						url: "https://github.com/me/api-gateway/actions/runs/184001/job/4",
					},
				],
			},
		}),
	],
	"texture-leak": [
		prSummary("texture-leak", 51, {
			changedFiles: 4,
			additions: 74,
			deletions: 22,
			ci: {
				autoInjectCI: true,
				checks: [],
				state: "failing",
				failingChecks: [
					{
						name: "render tests",
						status: "failed",
						conclusion: "failure",
						url: "https://github.com/me/webgl-preview/actions/runs/51001/job/1",
					},
					{
						name: "visual regression",
						status: "failed",
						conclusion: "failure",
						url: "https://github.com/me/webgl-preview/actions/runs/51001/job/2",
					},
				],
			},
			mergeability: {
				state: "conflicting",
				reasons: ["conflicts"],
				prUrl: "https://github.com/me/webgl-preview/pull/51",
				conflictFiles: [
					{
						path: "src/render/texture-cache.ts",
						url: "https://github.com/me/webgl-preview/pull/51",
					},
					{
						path: "src/render/webgl-context.ts",
						url: "https://github.com/me/webgl-preview/pull/51",
					},
				],
			},
		}),
	],
	"review-camera-pan": [
		prSummary("review-camera-pan", 52, {
			changedFiles: 6,
			additions: 128,
			deletions: 31,
			review: {
				decision: "approved",
				hasUnresolvedHumanComments: false,
				reviews: [
					{
						reviewerId: "prateek",
						autoInjectReview: true,
						verdict: "approved",
						submittedAt: minutesAgo(41),
						reviewUrl: "https://github.com/me/webgl-preview/pull/52#pullrequestreview-2001",
						body: "Pan clamping reads cleanly now and the easing feels right. Good to go.",
					},
					{
						reviewerId: "codex",
						autoInjectReview: true,
						isBot: true,
						verdict: "approved",
						submittedAt: minutesAgo(38),
						reviewUrl: "https://github.com/me/webgl-preview/pull/52#pullrequestreview-2002",
						body: "No issues found across the changed camera math.",
					},
				],
				unresolvedBy: [],
			},
		}),
	],
	"input-pointer-lock": [
		prSummary("input-pointer-lock", 56, {
			changedFiles: 3,
			additions: 48,
			deletions: 14,
			review: {
				decision: "changes_requested",
				hasUnresolvedHumanComments: true,
				reviews: [
					{
						reviewerId: "maya",
						autoInjectReview: true,
						verdict: "changes_requested",
						submittedAt: minutesAgo(24),
						reviewUrl: "https://github.com/me/webgl-preview/pull/56#pullrequestreview-1001",
						body: "Pointer lock leaks its pointermove listener when the canvas unmounts — tear it down in the effect cleanup.",
					},
					{
						reviewerId: "copilot",
						autoInjectReview: true,
						isBot: true,
						verdict: "none",
						submittedAt: minutesAgo(19),
						reviewUrl: "https://github.com/me/webgl-preview/pull/56#pullrequestreview-1002",
						body: "Consider guarding requestPointerLock behind a user-gesture check to avoid the console warning.",
					},
				],
				unresolvedBy: [
					{
						reviewerId: "maya",
						count: 3,
						reviewUrl: "https://github.com/me/webgl-preview/pull/56#pullrequestreview-1001",
						links: [
							{
								url: "https://github.com/me/webgl-preview/pull/56#discussion_r1001",
								file: "src/input/pointer-lock.ts",
								line: 88,
								autoInjectReview: true,
							},
							{
								url: "https://github.com/me/webgl-preview/pull/56#discussion_r1002",
								file: "src/input/keyboard.ts",
								line: 41,
								autoInjectReview: true,
							},
						],
					},
					{
						reviewerId: "copilot",
						count: 1,
						isBot: true,
						reviewUrl: "https://github.com/me/webgl-preview/pull/56#pullrequestreview-1002",
						links: [],
					},
				],
			},
		}),
	],
	"invoice-export": [
		prSummary("invoice-export", 117, {
			changedFiles: 8,
			additions: 212,
			deletions: 36,
			mergeability: {
				state: "blocked",
				reasons: ["behind_base", "review_required", "blocked_by_provider", "ci_failing"],
				prUrl: "https://github.com/me/billing-portal/pull/117",
				conflictFiles: [],
			},
		}),
	],
};

// Children the demo orchestrator "spawned", for the inspector's Workers
// section in browser preview mode (no control plane available there). Keyed by
// orchestrator session id.
const demoChild = (
	id: string,
	displayName: string,
	status: string,
	activityState: string,
	prs: CloudCpSessionChild["prs"],
	isTerminated = false,
): CloudCpSessionChild => ({
	id,
	orgId: "demo-org",
	projectId: "ao-demo",
	kind: "worker",
	harness: "claude-code",
	displayName,
	branch: `ao/${id.slice(0, 8)}`,
	mode: "trusted",
	interfaceMode: "tui",
	deniedCommands: [],
	activityState,
	status,
	runtimeConnected: !isTerminated,
	isTerminated,
	createdAt: hoursAgo(2),
	updatedAt: minutesAgo(4),
	prs,
});

const demoOrchestratorHeadChildren: CloudCpSessionChild[] = [
	demoChild("11111111-1111-4111-8111-111111111111", "Fix flaky CI", "ci_failed", "active", [
		{
			url: "https://github.com/me/ao-demo/pull/321",
			number: 321,
			state: "open",
			ci: "failing",
			review: "none",
			mergeability: "unstable",
			reviewComments: false,
			updatedAt: minutesAgo(6),
		},
	]),
	demoChild("22222222-2222-4222-8222-222222222222", "Dark mode toggle", "working", "active", []),
	demoChild(
		"33333333-3333-4333-8333-333333333333",
		"Update onboarding copy",
		"merged",
		"idle",
		[
			{
				url: "https://github.com/me/ao-demo/pull/318",
				number: 318,
				state: "merged",
				ci: "passing",
				review: "approved",
				mergeability: "mergeable",
				reviewComments: false,
				updatedAt: hoursAgo(1),
			},
		],
		true,
	),
	];

type DemoPr = [repo: string, number: number, state: CloudCpSessionChild["prs"][number]["state"], ci: string, review?: string, mergeability?: string];

// A busy orchestrator for the Workers list: every state the list groups by,
// PRs on several repositories, and one worker queued for cloud capacity.
const demoWorkerSpecs: Array<[name: string, status: string, activity: string, minutes: number, prs?: DemoPr[], extra?: Partial<CloudCpSessionChild>]> = [
	["verify-issue-9200", "ci_failed", "idle", 6, [["ao-demo", 9666, "open", "failing"]]],
	["usage-limit-fix", "changes_requested", "idle", 22, [["ao-cloud", 282, "open", "passing", "changes_requested"]]],
	["fork-push-rca", "needs_input", "waiting_input", 3, [], { harness: "codex" }],
	["move-session-rca", "needs_input", "blocked", 41],
	["credits-backend", "unknown", "unknown", 9, [], { runtimeConnected: false, runtimeState: "provisioning", startupError: { code: "capacity_unavailable", message: "Waiting for AO Cloud capacity", at: minutesAgo(9) } }],
	["billing-webhooks", "pr_open", "idle", 15, [["ao-cloud", 291, "open", "passing", "none", "conflicting"]]],
	["review-promo-codes", "working", "active", 1, [["ao-cloud", 288, "open", "pending"]]],
	["in-app-nudges", "working", "active", 2, [["ao-demo", 9671, "draft", "pending"], ["ao-cloud", 290, "open", "passing"]]],
	["sidebar-contrast", "working", "active", 4],
	["model-picker-persist", "working", "active", 12, [], { harness: "codex" }],
	["bot-sessions-path", "working", "active", 7, [["ao-demo", 9674, "open", "pending"]]],
	["archive-search-keys", "working", "active", 18],
	["review-comments-line", "working", "active", 3, [["ao-demo", 9668, "open", "passing"]]],
	["tailscale-tls-pairing", "working", "active", 9],
	["artifact-versions-ui", "working", "active", 5],
	["pricing-page-refresh", "working", "active", 11, [["ao-site", 141, "open", "pending"]]],
	["leave-shared", "review_pending", "idle", 35, [["ao-cloud", 286, "open", "passing"]]],
	["claim-pr-checks", "pr_open", "idle", 48, [["ao-demo", 9662, "open", "passing"], ["ao-cloud", 284, "open", "passing"]]],
	["cmdk-shortcuts", "review_pending", "idle", 64, [["ao-demo", 9655, "open", "passing"]]],
	["dialog-frame", "mergeable", "idle", 72, [["ao-demo", 9651, "open", "passing", "approved"]]],
	["settings-fields", "approved", "idle", 90, [["ao-demo", 9649, "open", "passing", "approved"]]],
	["auto-inject-ci", "review_pending", "idle", 230, [["ao-cloud", 264, "open", "passing"], ["ao-cloud", 263, "merged", "passing"]]],
	["sandbox-provider-pick", "idle", "idle", 95],
	["presence-touch", "idle", "idle", 130],
	["session-move-export", "idle", "idle", 160, [], { harness: "codex" }],
	["workspace-diff-perf", "idle", "idle", 260],
	["chrome-icon-set", "merged", "idle", 70, [["ao-demo", 9687, "merged", "passing", "approved"]], { isTerminated: true }],
	["interface-v2-default", "merged", "idle", 140, [["ao-demo", 9680, "merged", "passing", "approved"]], { isTerminated: true }],
	["bot-sessions", "merged", "idle", 220, [["ao-demo", 9474, "merged", "passing"], ["ao-cloud", 271, "merged", "passing"]], { isTerminated: true }],
	["resize-grip-line", "terminated", "exited", 980, [], { isTerminated: true }],
];

const demoWorkers: CloudCpSessionChild[] = demoWorkerSpecs.map(([name, status, activityState, minutes, prs = [], extra = {}], index) => ({
	...demoChild(`demo-worker-${String(index).padStart(2, "0")}`, name, status, activityState, prs.map(([repo, number, state, ci, review = "none", mergeability = "mergeable"]) => ({
		url: `https://github.com/me/${repo}/pull/${number}`,
		number,
		state,
		ci,
		review,
		mergeability,
		failingChecks: ci === "failing" ? [{ name: "typecheck", status: "failed" as const, conclusion: "failure" }, { name: "e2e-smoke", status: "failed" as const, conclusion: "failure" }] : undefined,
		reviewComments: false,
		updatedAt: minutesAgo(minutes),
	})), extra.isTerminated ?? false),
	updatedAt: minutesAgo(minutes),
	...extra,
}));

export const mockOrchestratorChildren: Record<string, CloudCpSessionChild[]> = {
	"ao-demo-orchestrator": [...demoOrchestratorHeadChildren, ...demoWorkers],
};

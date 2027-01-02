const DEFAULT_DAEMON_PORT = 3001;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function stripAoEnv(env = process.env) {
	const cleaned = {};
	for (const [key, value] of Object.entries(env)) {
		if (!key.startsWith("AO_") && value !== undefined) cleaned[key] = value;
	}
	return cleaned;
}

export function clearProcessAoEnv() {
	for (const key of Object.keys(process.env)) {
		if (key.startsWith("AO_")) delete process.env[key];
	}
}

export function parseDaemonUrl(raw) {
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`Invalid --daemon URL "${raw}". Expected http://127.0.0.1:<port>.`);
	}
	if (parsed.protocol !== "http:") {
		throw new Error(`--daemon must use http:// on loopback, got "${parsed.protocol}".`);
	}
	if (parsed.username || parsed.password) {
		throw new Error(`--daemon URL must not contain credentials.`);
	}
	if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
		throw new Error(`--daemon must point to loopback (127.0.0.1 or localhost), got "${parsed.hostname}".`);
	}
	if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
		throw new Error(`--daemon URL must be a bare origin (http://127.0.0.1:<port>), got "${raw}".`);
	}
	const explicitPort = parsed.port || (/:80(?:\/|$)/.test(raw.trim()) ? "80" : "");
	if (!explicitPort) {
		throw new Error(`--daemon requires an explicit port, got "${raw}".`);
	}
	const port = Number(explicitPort);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`--daemon requires a valid port (1-65535), got "${raw}".`);
	}
	if (port === DEFAULT_DAEMON_PORT) {
		throw new Error(
			`Refusing --daemon on port ${DEFAULT_DAEMON_PORT} (the installed app's default daemon). Point --daemon at an isolated dev daemon port instead.`,
		);
	}
	return `http://${parsed.hostname}:${port}`;
}

function kanbanColumnFor(status) {
	switch (status) {
		case "merged":
		case "approved":
		case "mergeable":
			return "ready";
		case "terminated":
			return "archive";
		case "review_pending":
		case "pr_open":
		case "draft":
			return "validating";
		case "needs_input":
		case "exited":
		case "no_signal":
		case "ci_failed":
		case "changes_requested":
			return "needs_review";
		default:
			return "building";
	}
}

function mapDaemonSession(session, projectId, projectName) {
	const statusReadiness = session.statusReadiness ?? "ready";
	const status = statusReadiness === "ready" ? (session.isTerminated ? "terminated" : (session.status || "working")) : "unknown";
	return {
		...session,
		workspaceId: projectId,
		workspaceName: projectName,
		title: session.terminalTitle ?? session.displayName ?? session.issueId ?? session.id,
		provider: session.harness || "claude-code",
		kind: session.kind === "orchestrator" ? "orchestrator" : session.kind === "worker" ? "worker" : undefined,
		mode: session.mode === "chat" ? "chat" : "tui",
		branch: session.branch || undefined,
		status,
		scmStatus: session.scmStatus || undefined,
		kanbanColumn: session.kanbanColumn || kanbanColumnFor(status),
		displayStatus: session.displayStatus || undefined,
		statusReadiness,
		isTerminated: Boolean(session.isTerminated),
		unread: Boolean(session.unread),
		latestMessage: session.latestMessage || undefined,
		activity: statusReadiness === "ready" ? (session.activity ?? { state: "idle", lastActivityAt: session.updatedAt }) : undefined,
		isPinned: Boolean(session.isPinned),
		pinnedAt: session.pinnedAt ?? undefined,
		prs: Array.isArray(session.prs) ? session.prs : [],
		artifactFiles: Array.isArray(session.artifactFiles) ? session.artifactFiles : undefined,
	};
}

async function fetchJsonGet(url) {
	const response = await fetch(url, {
		method: "GET",
		headers: { Accept: "application/json" },
		redirect: "error",
		signal: AbortSignal.timeout(5_000),
	});
	if (!response.ok) return null;
	return response.json();
}

export async function fetchReadOnlyDaemonSnapshot(rawDaemonUrl) {
	const daemonUrl = parseDaemonUrl(rawDaemonUrl);
	const health = await fetchJsonGet(`${daemonUrl}/healthz`).catch(() => null);
	if (!health || health.service !== "agent-orchestrator") {
		throw new Error(`No Orchestrator daemon answered /healthz at ${daemonUrl}.`);
	}

	const [projectsData, sessionsData, settingsData, notificationsData, readinessData, automationsData, usageReportData] =
		await Promise.all([
			fetchJsonGet(`${daemonUrl}/api/v1/projects`),
			fetchJsonGet(`${daemonUrl}/api/v1/sessions`),
			fetchJsonGet(`${daemonUrl}/api/v1/settings`).catch(() => null),
			fetchJsonGet(`${daemonUrl}/api/v1/notifications`).catch(() => null),
			fetchJsonGet(`${daemonUrl}/api/v1/agents/readiness`).catch(() => null),
			fetchJsonGet(`${daemonUrl}/api/v1/automations?limit=100`).catch(() => null),
			fetchJsonGet(`${daemonUrl}/api/v1/usage/report?days=7&offset=0&tz=UTC`).catch(() => null),
		]);

	if (!projectsData || !sessionsData) {
		throw new Error(`Failed to read /api/v1/projects and /api/v1/sessions from ${daemonUrl}.`);
	}

	const rawSessions = Array.isArray(sessionsData.sessions) ? sessionsData.sessions : [];
	const workspaces = (Array.isArray(projectsData.projects) ? projectsData.projects : []).map((project) => ({
		id: project.id,
		name: project.name,
		kind: project.kind,
		path: project.path,
		repoKey: project.repoKey || undefined,
		repo: project.repo || undefined,
		orchestratorAgent: project.orchestratorAgent || undefined,
		sessions: rawSessions
			.filter((session) => session.projectId === project.id)
			.map((session) => mapDaemonSession(session, project.id, project.name)),
	}));

	const standaloneSessions = rawSessions
		.filter((session) => !session.projectId)
		.map((session) => mapDaemonSession(session, "standalone", "Scratchpad"));
	if (standaloneSessions.length > 0) {
		workspaces.push({
			id: "standalone",
			name: "Scratchpad",
			kind: "standalone",
			path: "Not attached to a project",
			sessions: standaloneSessions,
		});
	}

	const apiFixtures = {
		...(settingsData ? { "/api/v1/settings": settingsData } : {}),
		...(notificationsData ? { "/api/v1/notifications": notificationsData } : {}),
		...(readinessData ? { "/api/v1/agents/readiness": readinessData } : {}),
		...(automationsData ? { "/api/v1/automations": automationsData } : {}),
		...(usageReportData ? { "/api/v1/usage/report": usageReportData } : {}),
	};

	return {
		daemonUrl,
		workspaces,
		apiFixtures,
		expandedProjectIds: workspaces.map((workspace) => workspace.id),
	};
}

export function buildSampleApiFixtures(now = new Date(), { sample = "v1" } = {}) {
	const nowIso = now.toISOString();
	const dayOffset = (daysAgo) => new Date(now.getTime() - daysAgo * 86_400_000).toISOString().slice(0, 10);
	const periods = [6, 5, 4, 3, 2, 1, 0].map(dayOffset);
	const sinceIso = `${periods[0]}T00:00:00Z`;

	return {
		"/api/v1/settings": {
			accountHandoff: false,
			archiveOnMerge: true,
			backgroundCi: false,
			chatHarnesses: ["claude-code", "codex", "cursor"],
			chatHibernationEnabled: false,
			claudeInChrome: "follow",
			client: "desktop",
			cloudControlPlaneUrl: "",
			cloudEnabled: false,
			commitAttribution: false,
			computerUse: false,
			defaultSessionMode: "chat",
			harnessDefaults: {},
			localEnabled: true,
			newAgentsHost: "",
			localOnly: false,
			localOnlyForced: false,
			moreArtifacts: false,
			testSuite: false,
			notificationsRevamp: false,
			orchestratorMode: sample === "v2" ? "v2" : "v1",
			orchestratorNotifications: { needsYou: true, routines: false },
			sessionRetentionDays: 30,
			skillSharing: false,
			standaloneDefault: {},
			trackerIntakeEnabled: false,
			versionRefresh: false,
		},
		"/api/v1/notifications": {
			notifications: [
				{
					id: "preview-notif-1",
					type: "needs_input",
					title: "Resolve reviewer feedback on terminal polish",
					body: "2 unresolved review comments on PR #318",
					createdAt: new Date(now.getTime() - 18 * 60_000).toISOString(),
					sessionId: "demo-needs-input",
					projectId: "ao-demo",
					prUrl: "https://github.com/Untrivial-ai/agent-orchestrator/pull/318",
					target: { kind: "session", sessionId: "demo-needs-input" },
					status: "unread",
				},
			],
			unreadCount: 1,
			unresolvedCount: 1,
		},
		"/api/v1/agents/readiness": {
			agents: [
				{
					id: "claude-code",
					label: "Claude Code",
					effectiveReadiness: "ready",
					usageCount: 14,
					lastUsedAt: nowIso,
					installation: {
						state: "installed",
						freshness: "fresh",
						reason: "",
						reasonCode: "",
						attemptedAt: nowIso,
						checkedAt: nowIso,
					},
					authentication: {
						state: "authorized",
						freshness: "fresh",
						reason: "",
						reasonCode: "",
						attemptedAt: nowIso,
						checkedAt: nowIso,
					},
				},
				{
					id: "codex",
					label: "Codex",
					effectiveReadiness: "ready",
					usageCount: 9,
					lastUsedAt: nowIso,
					installation: {
						state: "installed",
						freshness: "fresh",
						reason: "",
						reasonCode: "",
						attemptedAt: nowIso,
						checkedAt: nowIso,
					},
					authentication: {
						state: "authorized",
						freshness: "fresh",
						reason: "",
						reasonCode: "",
						attemptedAt: nowIso,
						checkedAt: nowIso,
					},
				},
				{
					id: "cursor",
					label: "Cursor",
					effectiveReadiness: "ready",
					usageCount: 4,
					lastUsedAt: nowIso,
					installation: {
						state: "installed",
						freshness: "fresh",
						reason: "",
						reasonCode: "",
						attemptedAt: nowIso,
						checkedAt: nowIso,
					},
					authentication: {
						state: "authorized",
						freshness: "fresh",
						reason: "",
						reasonCode: "",
						attemptedAt: nowIso,
						checkedAt: nowIso,
					},
				},
			],
		},
		"/api/v1/agents/install-jobs": { jobs: [] },
		"/api/v1/automations": {
			automations: [
				{
					id: "auto-nightly-triage",
					displayName: "Nightly CI flake triage",
					projectId: "ao-demo",
					kind: "worker",
					harness: "claude-code",
					mode: "chat",
					prompt: "Review failed CI runs from the last 24 hours and summarize recurring flakes.",
					rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
					timezone: "UTC",
					trigger: "schedule",
					templateId: "custom",
					useCase: "ci_triage",
					enabled: true,
					continueSession: false,
					createdAt: new Date(now.getTime() - 5 * 86_400_000).toISOString(),
					updatedAt: new Date(now.getTime() - 4 * 3_600_000).toISOString(),
					lastRunAt: new Date(now.getTime() - 4 * 3_600_000).toISOString(),
					nextRunAt: new Date(now.getTime() + 20 * 3_600_000).toISOString(),
					latestRun: {
						id: "run-101",
						status: "completed",
						scheduledFor: new Date(now.getTime() - 4 * 3_600_000).toISOString(),
						startedAt: new Date(now.getTime() - 4 * 3_600_000).toISOString(),
						finishedAt: new Date(now.getTime() - 4 * 3_600_000 + 180_000).toISOString(),
					},
				},
				{
					id: "auto-release-notes",
					displayName: "Weekly changelog draft",
					projectId: "docs-site",
					kind: "worker",
					harness: "codex",
					mode: "chat",
					prompt: "Draft release notes from pull requests merged since Monday.",
					rrule: "FREQ=WEEKLY;BYDAY=FR;BYHOUR=16;BYMINUTE=0",
					timezone: "UTC",
					trigger: "schedule",
					templateId: "weekly_release_notes_v1",
					useCase: "release_notes",
					enabled: true,
					continueSession: false,
					createdAt: new Date(now.getTime() - 12 * 86_400_000).toISOString(),
					updatedAt: new Date(now.getTime() - 3 * 86_400_000).toISOString(),
					lastRunAt: new Date(now.getTime() - 3 * 86_400_000).toISOString(),
					nextRunAt: new Date(now.getTime() + 4 * 86_400_000).toISOString(),
					latestRun: {
						id: "run-102",
						status: "completed",
						scheduledFor: new Date(now.getTime() - 3 * 86_400_000).toISOString(),
						startedAt: new Date(now.getTime() - 3 * 86_400_000).toISOString(),
						finishedAt: new Date(now.getTime() - 3 * 86_400_000 + 240_000).toISOString(),
					},
				},
			],
		},
		"/api/v1/usage/report": {
			days: 7,
			resolution: "day",
			periods,
			since: sinceIso,
			until: nowIso,
			timeZone: "UTC",
			rows: [
				{
					period: periods[4],
					harness: "claude-code",
					model: "claude-sonnet-4-5",
					speed: "standard",
					inputTokens: 420_000,
					cacheReadTokens: 1_850_000,
					cacheWriteTokens: 160_000,
					outputTokens: 64_000,
					inputCostNanos: 1_260_000_000,
					cacheReadCostNanos: 555_000_000,
					cacheWriteCostNanos: 600_000_000,
					outputCostNanos: 960_000_000,
					costNanos: 3_375_000_000,
					premiumNanos: 0,
					cacheSavingsNanos: 4_995_000_000,
					events: 28,
					pricedEvents: 28,
				},
				{
					period: periods[5],
					harness: "codex",
					model: "gpt-5.4",
					speed: "standard",
					inputTokens: 310_000,
					cacheReadTokens: 980_000,
					cacheWriteTokens: 0,
					outputTokens: 52_000,
					inputCostNanos: 775_000_000,
					cacheReadCostNanos: 245_000_000,
					cacheWriteCostNanos: 0,
					outputCostNanos: 780_000_000,
					costNanos: 1_800_000_000,
					premiumNanos: 0,
					cacheSavingsNanos: 2_205_000_000,
					events: 19,
					pricedEvents: 19,
				},
				{
					period: periods[6],
					harness: "claude-code",
					model: "claude-opus-4-6",
					speed: "standard",
					inputTokens: 240_000,
					cacheReadTokens: 1_420_000,
					cacheWriteTokens: 120_000,
					outputTokens: 48_000,
					inputCostNanos: 1_200_000_000,
					cacheReadCostNanos: 710_000_000,
					cacheWriteCostNanos: 750_000_000,
					outputCostNanos: 1_200_000_000,
					costNanos: 3_860_000_000,
					premiumNanos: 0,
					cacheSavingsNanos: 6_390_000_000,
					events: 22,
					pricedEvents: 22,
				},
			],
			sessions: [
				{
					sessionId: "demo-needs-input",
					projectId: "ao-demo",
					title: "Resolve reviewer feedback on terminal polish",
					harness: "claude-code",
					costNanos: 3_860_000_000,
					tokens: 1_828_000,
					events: 22,
					pricedEvents: 22,
					lastUsedAt: nowIso,
				},
				{
					sessionId: "demo-working",
					projectId: "ao-demo",
					title: "Build screenshot-ready dashboard data",
					harness: "codex",
					costNanos: 1_800_000_000,
					tokens: 1_342_000,
					events: 19,
					pricedEvents: 19,
					lastUsedAt: nowIso,
				},
			],
		},
		"/api/v1/usage/prices": { models: [], overrides: [] },
		"/api/v1/usage/sessions": { sessions: [] },
		"/api/v1/usage/sessions/memory": { sessions: [] },
		"/api/v1/usage/memory/pressure": { pressureRaw: 38, pressureSource: "available_pct" },
		"/api/v1/agents/accounts": { accounts: [] },
		"/api/v1/agents/accounts/usage": { days: 7, usage: [] },
		"/api/v1/sessions/background-tasks": { sessions: [] },
		"/api/v1/awake": {
			active: false,
			capabilities: [],
			lidActive: false,
			observation: { observedAt: nowIso, thermal: "nominal" },
			paused: false,
			reason: "",
			sessions: [],
			settings: { stopBatteryPercent: 20 },
		},
	};
}

export function sampleProjectResponse(id) {
	return {
		status: "ok",
		project: {
			id,
			name: id,
			path: `/demo/${id}`,
			repo: `demo/${id}`,
			kind: "single_repo",
			defaultBranch: "main",
			folderMissing: false,
		},
	};
}

export function sampleWorkspaceManifest(sessionId) {
	const files = [
		{
			path: "frontend/src/renderer/components/TerminalPane.tsx",
			status: "modified",
			additions: 41,
			deletions: 9,
			size: 12_480,
			binary: false,
			editable: true,
			fileFingerprint: `preview-v1:${sessionId}:TerminalPane.tsx`,
		},
		{
			path: "frontend/src/renderer/styles.css",
			status: "modified",
			additions: 27,
			deletions: 3,
			size: 48_210,
			binary: false,
			editable: true,
			fileFingerprint: `preview-v1:${sessionId}:styles.css`,
		},
	];
	return {
		sessionId,
		compareMode: "base",
		compareBaseRef: "origin/main",
		compareBaseSha: "a1b2c3d4",
		degraded: false,
		refreshing: false,
		stale: false,
		truncated: false,
		workspaceVersion: `preview-${sessionId}`,
		files,
		sections: { committed: [], staged: [], uncommitted: files, unstaged: files, untracked: [] },
		summary: { files: files.length, additions: 68, deletions: 12 },
	};
}

export function sampleWorkspaceFiles(sessionId) {
	const { refreshing: _refreshing, stale: _stale, ...base } = sampleWorkspaceManifest(sessionId);
	return { ...base, commits: [] };
}

export function sampleWorkspaceHistory(sessionId) {
	return {
		sessionId,
		commits: [],
		view: { kind: "checked_out", rangeMode: "since_base" },
	};
}

export function sampleWorkspaceBranches(sessionId) {
	return {
		sessionId,
		supported: true,
		truncated: false,
		defaultBranch: "main",
		branches: [
			{
				name: "demo/terminal-polish",
				kind: "local",
				checkedOut: true,
				isDefault: false,
			},
			{
				name: "main",
				kind: "local",
				checkedOut: false,
				isDefault: true,
			},
		],
	};
}

export function sampleSessionBackgroundTasks(sessionId) {
	return {
		sessionId,
		controllerGeneration: "preview-1",
		tasks: [],
		availability: "ready",
		watching: false,
	};
}

const V2_SPAWNS = {
	"web-app-orchestrator": {
		earlier: [
			["wa-in-review", "Paginate the sessions API"],
			["wa-ready", "Upgrade React Router to v7"],
			["wa-merged", "Remove the legacy feature flags"],
			["wa-idle", "Audit the bundle size"],
			["wa-checking", "Profile the board's first render"],
			["wa-no-signal", "Translate the settings page", "codex"],
			["wa-start-failed", "Add Storybook stories for Button", "codex"],
			["wa-exited", "Migrate the CSS tokens"],
			["wa-terminated", "Spike: server-side rendering"],
		],
		live: [
			["wa-working", "Add a dark mode toggle to Settings"],
			["wa-needs-input", "Pick a chart library for the usage page"],
			["wa-ci-failed", "Fix the flaky login end-to-end test"],
			["wa-starting", "Write the onboarding checklist"],
		],
	},
	"docs-site-orchestrator": {
		earlier: [
			["dc-working", "Document the web preview's --stop flag"],
			["dc-ready", "Fix broken links in the CLI guide"],
		],
		live: [],
	},
};

export function sampleV2EnsureChat(projectId, now = new Date()) {
	const at = (minutes) => new Date(now.getTime() - minutes * 60_000).toISOString();
	return {
		state: "ready",
		session: {
			id: `${projectId}-orchestrator`,
			projectId,
			kind: "orchestrator",
			mode: "chat",
			status: "working",
			displayStatus: "Working",
			statusReadiness: "ready",
			kanbanColumn: "building",
			activity: { state: "active", lastActivityAt: at(1) },
			outputType: "none",
			isPinned: false,
			isTerminated: false,
			needsResume: false,
			chatProviderPreserved: false,
			autoInjectCI: false,
			autoInjectReview: false,
			autoInjectConflicts: false,
			autoReviewEnabled: false,
			terminateOnPrMerge: false,
			workspacePublished: false,
			createdAt: at(30 * 60),
			updatedAt: at(1),
		},
	};
}

export function sampleV2ProjectRepos(projectId) {
	return { repos: [{ name: projectId, relativePath: ".", repo: `demo/${projectId}`, origin: "project" }] };
}

export function sampleV2Conversation(sessionId, now = new Date()) {
	const at = (minutes) => new Date(now.getTime() - minutes * 60_000).toISOString();
	const projectId = sessionId.replace(/-orchestrator$/, "");
	const spawns = V2_SPAWNS[sessionId];
	const items = [];
	const turns = [];
	let sequence = 0;
	const message = (role, text, minutesAgo, turnId, streaming = false) => {
		sequence += 1;
		items.push({
			kind: "message",
			id: `${sessionId}-m${sequence}`,
			role,
			origin: role === "user" ? "human" : "provider",
			...(role === "user" ? { authoredByUser: true } : {}),
			text,
			sequence,
			revision: 1,
			createdAt: at(minutesAgo),
			turnId,
			streaming,
			editAvailable: false,
		});
	};
	const spawned = (rows, minutesAgo, turnId) => {
		for (const [targetSessionId, displayName, harness = "claude-code"] of rows) {
			sequence += 1;
			items.push({
				kind: "activity",
				id: `${sessionId}-a${sequence}`,
				activityKind: "ao_action",
				status: "completed",
				summary: `Started ${displayName}`,
				sequence,
				revision: 1,
				createdAt: at(minutesAgo),
				turnId,
				detail: {
					action: "session.spawned",
					targetSessionId,
					displayName,
					harness,
					href: `ao://sessions/${projectId}/${targetSessionId}`,
				},
			});
		}
	};

	if (sessionId === "web-app-orchestrator") {
		turns.push({ id: "t1", state: "completed", requestedAt: at(26 * 60), startedAt: at(26 * 60), completedAt: at(26 * 60 - 3) });
		message("user", "Here's the Q1 list: sessions pagination, the React Router upgrade, dropping the legacy flags, a bundle audit and the CSS token migration. Split it up and keep me posted.", 26 * 60, "t1");
		message("assistant", "On it. I split the list into workers and will report back as each one moves.", 26 * 60 - 2, "t1");
		spawned(spawns.earlier, 26 * 60 - 2, "t1");
		turns.push({ id: "t2", state: "running", requestedAt: at(2), startedAt: at(2) });
		message("user", "Where are we? Also start on dark mode, the usage charts, the flaky login test and the onboarding checklist.", 2, "t2");
		spawned(spawns.live, 1, "t2");
		message("assistant", "Dark mode is underway. The usage charts worker needs you to pick a library, and the login test PR is failing CI, so I'm reading the log now.", 0, "t2", true);
	} else if (sessionId === "docs-site-orchestrator") {
		turns.push({ id: "t1", state: "completed", requestedAt: at(60), startedAt: at(60), completedAt: at(55) });
		message("user", "Document the web preview's new --stop flag, and fix the broken links in the CLI guide.", 60, "t1");
		message("assistant", "Two workers are on it, one for each.", 58, "t1");
		spawned(spawns.earlier, 58, "t1");
		message("assistant", "The links fix is approved and ready to merge. The --stop docs are still being written.", 6, "t1");
	}

	const running = turns.some((turn) => turn.state === "running");
	return {
		sessionId,
		conversationId: `${sessionId}-conversation`,
		mode: "chat",
		controller: running ? "busy" : "ready",
		messages: items.filter((item) => item.kind === "message"),
		activities: items.filter((item) => item.kind === "activity"),
		turns,
		continueTurnId: "",
		latestSequence: sequence,
		hasMoreBefore: false,
		nativeForkAvailableAfterSequence: 0,
		branchedFromEarlierMessage: false,
		settings: {},
	};
}

function answerApiFixture(req, apiFixtures, { isDaemonSnapshot = false, sample = "v1", now = new Date() } = {}) {
	const parsed = new URL(req.url, "http://127.0.0.1");
	const pathname = parsed.pathname;
	const method = (req.method || "GET").toUpperCase();

	if (method === "POST" && pathname === "/api/v1/agents/readiness/ensure") {
		if (Object.hasOwn(apiFixtures, "/api/v1/agents/readiness")) {
			return { status: 200, body: apiFixtures["/api/v1/agents/readiness"] };
		}
		return isDaemonSnapshot
			? { status: 404, body: { error: "Not found", code: "PREVIEW_NOT_AVAILABLE", message: "Readiness snapshot unavailable." } }
			: { status: 200, body: { agents: [] } };
	}

	const ensureChatMatch = /^\/api\/v1\/projects\/([^/]+)\/orchestrator\/ensure-chat$/.exec(pathname);
	if (sample === "v2" && method === "POST" && ensureChatMatch) {
		return { status: 200, body: sampleV2EnsureChat(decodeURIComponent(ensureChatMatch[1]), now) };
	}

	if (method !== "GET" && method !== "HEAD") {
		return {
			status: 405,
			body: {
				error: "Read-only web preview",
				code: "READ_ONLY_PREVIEW",
				message: "Mutations are disabled in web preview mode.",
			},
		};
	}

	if (Object.hasOwn(apiFixtures, pathname)) {
		return { status: 200, body: apiFixtures[pathname] };
	}

	if (pathname === "/healthz" || pathname === "/readyz") {
		return { status: 200, body: { status: "ok", service: "agent-orchestrator-web-preview" } };
	}

	if (!isDaemonSnapshot) {
		const projectMatch = /^\/api\/v1\/projects\/([^/]+)$/.exec(pathname);
		if (projectMatch) {
			return { status: 200, body: sampleProjectResponse(decodeURIComponent(projectMatch[1])) };
		}
		const manifestMatch = /^\/api\/v1\/sessions\/([^/]+)\/workspace\/manifest$/.exec(pathname);
		if (manifestMatch) {
			return { status: 200, body: sampleWorkspaceManifest(decodeURIComponent(manifestMatch[1])) };
		}
		const filesMatch = /^\/api\/v1\/sessions\/([^/]+)\/workspace\/files$/.exec(pathname);
		if (filesMatch) {
			return { status: 200, body: sampleWorkspaceFiles(decodeURIComponent(filesMatch[1])) };
		}
		const historyMatch = /^\/api\/v1\/sessions\/([^/]+)\/workspace\/history$/.exec(pathname);
		if (historyMatch) {
			return { status: 200, body: sampleWorkspaceHistory(decodeURIComponent(historyMatch[1])) };
		}
		const branchesMatch = /^\/api\/v1\/sessions\/([^/]+)\/workspace\/branches$/.exec(pathname);
		if (branchesMatch) {
			return { status: 200, body: sampleWorkspaceBranches(decodeURIComponent(branchesMatch[1])) };
		}
		const tasksMatch = /^\/api\/v1\/sessions\/([^/]+)\/background-tasks$/.exec(pathname);
		if (tasksMatch) {
			return { status: 200, body: sampleSessionBackgroundTasks(decodeURIComponent(tasksMatch[1])) };
		}
	}

	if (sample === "v2") {
		const conversationMatch = /^\/api\/v1\/sessions\/([^/]+)\/conversation$/.exec(pathname);
		if (conversationMatch) {
			return { status: 200, body: sampleV2Conversation(decodeURIComponent(conversationMatch[1]), now) };
		}
		const reposMatch = /^\/api\/v1\/projects\/([^/]+)\/repos$/.exec(pathname);
		if (reposMatch) {
			return { status: 200, body: sampleV2ProjectRepos(decodeURIComponent(reposMatch[1])) };
		}
		if (/^\/api\/v1\/projects\/[^/]+\/routines$/.test(pathname)) {
			return { status: 200, body: { routines: [] } };
		}
	}

	return {
		status: 404,
		body: {
			error: "Not found",
			code: "PREVIEW_NOT_AVAILABLE",
			message: `Endpoint ${pathname} is not mocked in web preview.`,
		},
	};
}

export function buildPreviewInitScript({
	port,
	theme = "dark",
	style = "rose-pine",
	locale = "en",
	workspaces = null,
	expandedProjectIds = ["ao-demo", "docs-site"],
	preserveStorage = false,
	sample = "v1",
}) {
	const payload = JSON.stringify({
		port,
		theme,
		style,
		locale,
		workspaces,
		expandedProjectIds,
		preserveStorage,
		sample,
	}).replace(/</g, "\\u003c");

	return `(() => {
	const cfg = ${payload};
	try {
		if (!cfg.preserveStorage) {
			localStorage.setItem("ao.theme", cfg.theme);
			localStorage.setItem("ao.theme-style", cfg.style);
			localStorage.setItem("ao.windowTranslucency", "false");
			localStorage.setItem("ao.sidebar.expanded-projects", JSON.stringify(cfg.expandedProjectIds));
		} else {
			if (!localStorage.getItem("ao.theme")) localStorage.setItem("ao.theme", cfg.theme);
			if (!localStorage.getItem("ao.theme-style")) localStorage.setItem("ao.theme-style", cfg.style);
			localStorage.setItem("ao.windowTranslucency", "false");
		}
	} catch {}

	if (cfg.sample === "v2") {
		window.__aoPreviewSample = "v2";
		try {
			if (!cfg.preserveStorage || !localStorage.getItem("ao.sidebar.session-read")) {
				localStorage.setItem("ao.sidebar.session-read", JSON.stringify({ baseline: Date.now() - 15 * 60_000, readAt: {} }));
			}
			localStorage.removeItem("ao.legacySidebar");
		} catch {}
		const loadedAt = String(Date.now());
		const nativeFetch = window.fetch.bind(window);
		window.fetch = (input, init) => {
			const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (!href.includes("/api/v1/")) return nativeFetch(input, init);
			const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
			headers.set("x-ao-preview-loaded-at", loadedAt);
			return nativeFetch(input, { ...init, headers });
		};
	}

	if (cfg.workspaces && !window.__aoFakeAgent) {
		window.__aoDaemonSnapshot = true;
		window.__aoFakeAgent = {
			snapshot: () => cfg.workspaces,
		};
	}

	const NativeEventSource = window.EventSource;
	if (NativeEventSource) {
		class PreviewEventSource extends EventTarget {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSED = 2;
			CONNECTING = 0;
			OPEN = 1;
			CLOSED = 2;
			readyState = 0;
			withCredentials = false;
			onopen = null;
			onmessage = null;
			onerror = null;
			constructor(url, init) {
				super();
				const href = String(url);
				if (href.includes("/api/v1/events") || href.includes("/api/v1/notifications/stream") || href.includes("/workspace/events")) {
					this.url = href;
					queueMicrotask(() => {
						if (this.readyState === 2) return;
						this.readyState = 1;
						const ev = new Event("open");
						this.onopen?.(ev);
						this.dispatchEvent(ev);
					});
					return;
				}
				return new NativeEventSource(url, init);
			}
			close() {
				this.readyState = 2;
			}
		}
		window.EventSource = PreviewEventSource;
	}
})();`;
}

function previewPageLoadedAt(req) {
	const loadedAt = Number(req.headers?.["x-ao-preview-loaded-at"]);
	return Number.isFinite(loadedAt) && loadedAt > 0 ? new Date(loadedAt) : new Date();
}

export function createPreviewVitePlugin({
	port,
	theme = "dark",
	style = "rose-pine",
	locale = "en",
	workspaces = null,
	expandedProjectIds = ["ao-demo", "docs-site"],
	sample = "v1",
	apiFixtures = buildSampleApiFixtures(new Date(), { sample }),
	preserveStorage = false,
}) {
	const initScript = buildPreviewInitScript({
		port,
		theme,
		style,
		locale,
		workspaces,
		expandedProjectIds,
		preserveStorage,
		sample,
	});

	return {
		name: "ao-web-preview-bridge",
		enforce: "pre",
		transformIndexHtml() {
			return [
				{
					tag: "script",
					children: initScript,
					injectTo: "head-prepend",
				},
			];
		},
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				if (!req.url?.startsWith("/api/") && req.url !== "/healthz" && req.url !== "/readyz") {
					return next();
				}
				const reply = answerApiFixture(req, apiFixtures, {
					isDaemonSnapshot: Array.isArray(workspaces),
					sample,
					now: previewPageLoadedAt(req),
				});
				res.writeHead(reply.status, { "Content-Type": "application/json; charset=utf-8" });
				res.end(JSON.stringify(reply.body));
			});
		},
	};
}

import { markApiError } from "../lib/reported-errors";
import { type QueryClient, replaceEqualDeep, useQueries, useQuery, useQueryClient, type Query } from "@tanstack/react-query";
import { useRemoteUnpinStore, withRemoteUnpins } from "../stores/remote-unpin-store";
import { cleanUpLegacyPreparedCloudSessions } from "../lib/cloud-session-prestart";
import type { TraySessionEntry } from "../../shared/tray";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useStableArray } from "./useStable";
import type { components } from "../../api/schema";
import { apiClient, apiErrorCode, hasTrustedApiBaseUrl } from "../lib/api-client";
import { startsInPlace } from "../lib/cloud-offering";
import { cloudFoldersRead } from "../lib/cloud-session-folders";
import { CLOUD_WORKSPACE_LAYOUT, isCloudWorkspaceProject, projectRepositoryUrls, repoDirName } from "../lib/cloud-project-repos";
import { CloudCpError, type CloudCpClient, type CloudCpProject, type CloudCpSession, type CloudCpSharedProject, type CloudCpSessionArtifact } from "../lib/cloud-cp";
import { useCloudCp } from "./useCloudCp";
import { rememberSharedSessions } from "../lib/shared-session-memory";
import { cloudSessionWebLink } from "../lib/session-links";
import { cloudArtifactFilesQueryKey, cloudArtifactSessionFilesQueryKey } from "./useCloudArtifacts";
import { useCloudOrg } from "./useCloudOrg";
import { mockV2Workspaces, mockWorkspaces } from "../lib/mock-data";
import { previewSample, usesPreviewWorkspaceData } from "../lib/preview-mode";
import { toReviewerHarnessId } from "../lib/reviewer-harnesses";
import { captureRendererEvent } from "../lib/telemetry";
import { aoBridge } from "../lib/bridge";
import { withQueryFields } from "../lib/query-result";
import type { SourceState } from "../lib/sidebar-snapshot";
import { refetchWhenOlderThan } from "../lib/refetch-when-older-than";
import { getEventsConnectionState } from "../lib/events-connection";
import { clientForHost } from "../lib/host-clients";
import { noteRemoteHostAnswered } from "../lib/remote-chat-cache";
import { queryClient } from "../lib/query-client";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { useConnectedHosts } from "./useHostConnection";
import { requestRemoteHostCheck } from "./useRemoteHosts";
import { applyOptimisticSessionKills, optimisticSessionKillsVersion, subscribeOptimisticSessionKills } from "./optimistic-session-kills";
import { applyOptimisticPins, applyOptimisticWorkspacePins } from "./optimistic-session-pins";
import { applyOptimisticProjectRemovals, isOptimisticallyRemovedProject, optimisticProjectRemovalsVersion, subscribeOptimisticProjectRemovals } from "./optimistic-project-removals";
import { renameReadStarted, useOptimisticRenamesVersion } from "./optimistic-renames";
import {
	applyOptimisticCloudSessionTitles,
	applyOptimisticSessionTitles,
	applyOptimisticSessionViewTitles,
	withOptimisticCloudSessionTitle,
	withOptimisticSessionTitle,
} from "./optimistic-session-titles";
import { isKanbanColumn } from "@aoagents/product-ui";
import { appI18n } from "../i18n";
import {
	type PRState,
	type PullRequestFacts,
	type SessionArtifact,
	toAgentProvider,
	isWorkerTarget,
	parentOrchestratorProject,
	toKanbanColumn,
	toProjectKind,
	toSessionActivity,
	toSessionStatus,
	earlierTerminalOrchestrator,
	newerChatOrchestrator,
	newestActiveOrchestrator,
	attentionZone,
	workerSessions,
	type WorkspaceSession,
	type WorkspaceShare,
	type WorkspaceShareSource,
	type WorkspaceSummary,
	STANDALONE_PROJECT_KIND,
	STANDALONE_WORKSPACE_ID,
	isGuestOrchestrator,
	isOrchestratorSession,
} from "../types/workspace";

function standaloneWorkspaceName(): string {
	return appI18n.t("standalone.workspaceName");
}

export function standaloneWorkspace(sessions: WorkspaceSession[]): WorkspaceSummary {
	return {
		id: STANDALONE_WORKSPACE_ID,
		name: standaloneWorkspaceName(),
		kind: STANDALONE_PROJECT_KIND,
		path: "Not attached to a project",
		sessions,
	};
}

function placeStandaloneWorkspaceLast(workspaces: WorkspaceSummary[]): WorkspaceSummary[] {
	const standalone = workspaces.find((workspace) => workspace.id === STANDALONE_WORKSPACE_ID);
	if (!standalone) return workspaces;
	return [...workspaces.filter((workspace) => workspace.id !== STANDALONE_WORKSPACE_ID), standalone];
}

function toPullRequestFacts(pr: components["schemas"]["SessionPRFacts"]): PullRequestFacts {
	return {
		url: pr.url,
		number: pr.number,
		state: pr.state as PRState,
		ci: pr.ci,
		review: pr.review,
		mergeability: pr.mergeability,
		reviewComments: pr.reviewComments,
		updatedAt: pr.updatedAt,
		...(pr.stackParent ? { stackParent: pr.stackParent } : {}),
		...(pr.title ? { title: pr.title } : {}),
		...(pr.changedFiles ? { additions: pr.additions ?? 0, deletions: pr.deletions ?? 0, changedFiles: pr.changedFiles } : {}),
		...(pr.checks ? { checks: pr.checks } : {}),
	};
}

export function toSessionArtifact(artifact: components["schemas"]["SessionArtifact"]): SessionArtifact {
	return {
		...(artifact.id ? { id: artifact.id } : {}),
		...(artifact.deleteToken ? { deleteToken: artifact.deleteToken } : {}),
		kind: artifact.kind,
		name: artifact.name,
		path: artifact.path,
		previewUrl: artifact.previewUrl,
		rawUrl: artifact.rawUrl,
		inlineUrl: artifact.inlineUrl,
		size: artifact.size,
		updatedAt: artifact.updatedAt,
		registered: artifact.registered,
		...(artifact.previousPaths?.length ? { previousPaths: artifact.previousPaths } : {}),
		// Set while the file is published from this computer; the Artifacts list marks it.
		...(artifact.shareUrl ? { shareUrl: artifact.shareUrl } : {}),
		// Who that link opens for, as recorded, so a mark shows its globe or link before the link list is read.
		...(artifact.shareUrl && artifact.shareAccess ? { shareAccess: artifact.shareAccess } : {}),
	};
}

export function toWorkspaceSession(
	session: components["schemas"]["ControllersSessionView"],
	project: Pick<WorkspaceSummary, "id" | "name">,
): WorkspaceSession {
	const statusReadiness = session.statusReadiness ?? "ready";
	const status = statusReadiness === "ready" ? toSessionStatus(session.status, session.isTerminated) : "unknown";
	const scmStatus = session.scmStatus ? toSessionStatus(session.scmStatus) : undefined;
	const kanbanColumn = toKanbanColumn(session.kanbanColumn, status);
	const activity = statusReadiness === "ready" ? toSessionActivity(session.activity) : undefined;
	if (statusReadiness === "ready" && status === "unknown") reportUnknownSessionField("status", session.status);
	if (statusReadiness === "ready" && (!activity || activity.state === "unknown")) {
		reportUnknownSessionField("activity", session.activity?.state);
	}
	return {
		id: session.id,
		url: session.url,
		terminalHandleId: session.terminalHandleId,
		terminalGeneration: session.terminalGeneration,
		workspaceId: project.id,
		workspaceName: project.name,
		title: session.terminalTitle ?? session.displayName ?? session.issueId ?? session.id,
		issueId: session.issueId,
		provider: toAgentProvider(session.harness),
		roleAgent: session.roleAgent ? toAgentProvider(session.roleAgent) : undefined,
		model: session.model,
		effort: session.effort,
		reviewerHarness: toReviewerHarnessId(session.reviewerHarness),
		reviewerConfig: session.reviewerConfig
			? {
					model: session.reviewerConfig.model ?? undefined,
					mode: session.reviewerConfig.mode ?? undefined,
					effort: session.reviewerConfig.effort ?? undefined,
					permissions: session.reviewerConfig.permissions ?? undefined,
				}
			: undefined,
		autoReviewEnabled: session.autoReviewEnabled ?? false,
		kind: session.kind === "orchestrator" ? "orchestrator" : session.kind === "worker" ? "worker" : undefined,
		mode: session.mode === "chat" ? "chat" : "tui",
		branch: session.branch || undefined,
		status,
		scmStatus,
		kanbanColumn,
		displayStatus: session.displayStatus || undefined,
		statusReadiness,
		provisionState: session.provisionState,
		...(typeof session.workspacePublished === "boolean" ? { workspacePublished: session.workspacePublished } : {}),
		provisionError: session.provisionError || undefined,
		provisionSteps: session.provisionSteps?.map((step) => ({
			id: step.id,
			status: step.status,
			startedAt: step.startedAt ?? undefined,
			endedAt: step.endedAt ?? undefined,
		})),
		branchState: session.branchState,
		branchNaming: session.branchNaming,
		staleBinary: session.staleBinary ? { version: session.staleBinary.version, since: session.staleBinary.since, switchFailedAt: session.staleBinary.switchFailedAt ?? undefined } : undefined,
		isTerminated: session.isTerminated,
		workspaceCleanup: session.workspaceCleanup,
		workspaceCleanupReportOnly: session.workspaceCleanupReportOnly,
		chatProviderPreserved: session.chatProviderPreserved,
		needsResume: session.needsResume,
		terminateOnPrMerge: session.terminateOnPrMerge ?? (session.kind === "worker"),
		autoInjectReview: session.autoInjectReview ?? true,
		autoInjectCI: session.autoInjectCI ?? true,
		...(session.movedTo ? { movedTo: { orgId: session.movedTo.orgId, sessionId: session.movedTo.sessionId, at: session.movedTo.at } } : {}),
		...(session.moveStarted ? { moveStarted: session.moveStarted } : {}),
		...(session.ownerName ? { ownerName: session.ownerName } : {}),
		...(session.cloudOrigin ? { cloudOrigin: session.cloudOrigin } : {}),
		...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		lastUserMessageAt: session.lastUserMessageAt ?? undefined,
		lastInteractionAt: session.lastInteractionAt ?? undefined,
		replyAt: session.replyAt ?? undefined,
		readAt: session.readAt ?? undefined,
		unread: session.unread,
		latestMessage: session.latestMessage || undefined,
		activity,
		previewUrl: session.previewUrl,
		previewRevision: session.previewRevision,
		isPinned: session.isPinned ?? false,
		pinnedAt: session.pinnedAt ?? undefined,
		prs: (session.prs ?? []).map(toPullRequestFacts),
		outputType: session.outputType,
		...(session.requestedOutput ? { requestedOutput: session.requestedOutput } : {}),
		artifactFiles: session.artifactFiles?.map(toSessionArtifact),
		...(session.artifactDeleteKeepsOtherFiles ? { artifactDeleteKeepsOtherFiles: true } : {}),
	};
}

export const workspaceQueryKey = ["workspaces"] as const;
export const remoteWorkspaceQueryKey = (hostId: string) => ["remote-workspaces", hostId] as const;
export const workspaceQueryKeyForHost = (hostId?: string) => hostId ? remoteWorkspaceQueryKey(hostId) : workspaceQueryKey;
export const remoteProjectsQueryKey = (hostId: string) => [...remoteWorkspaceQueryKey(hostId), "projects"] as const;
export const remoteSessionsQueryKey = (hostId: string) => [...remoteWorkspaceQueryKey(hostId), "sessions"] as const;

export async function markSessionArchived(queryClient: QueryClient, sessionId: string, hostId?: string) {
	await Promise.all([
		queryClient.cancelQueries({ queryKey: workspaceQueryKeyForHost(hostId), exact: true }),
		!hostId && queryClient.cancelQueries({ queryKey: ["session", sessionId], exact: true }),
	]);
	const archive = (session: WorkspaceSession): WorkspaceSession =>
		session.id === sessionId && !session.cloud && !session.isTerminated ? { ...session, isTerminated: true } : session;
	queryClient.setQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId), (workspaces) =>
		workspaces?.map((workspace) => ({ ...workspace, sessions: workspace.sessions.map(archive) })),
	);
	if (!hostId) {
		queryClient.setQueryData<WorkspaceSession>(["session", sessionId], (session) => session && archive(session));
	}
}

/** Rereads the lists a session's artifacts are shown from, after a file was saved to them. */
export async function refreshSessionArtifacts(queryClient: QueryClient, sessionId: string, hostId?: string): Promise<void> {
	await Promise.all([
		queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) }),
		!hostId && queryClient.invalidateQueries({ queryKey: ["session", sessionId], exact: true }),
	]);
}

const lastRemoteHealthRecheck = new Map<string, number>();

function recheckRemoteHost(hostId: string, status?: number): void {
	// 530: Cloudflare answers for a fixed address whose machine is offline.
	if (status !== undefined && ![401, 403, 426, 502, 503, 504, 530].includes(status)) return;
	const now = Date.now();
	const last = lastRemoteHealthRecheck.get(hostId);
	if (last !== undefined && now >= last && now - last < 2_000) return;
	lastRemoteHealthRecheck.set(hostId, now);
	requestRemoteHostCheck(hostId);
}
export function workspaceStatusesChecking(workspaces: WorkspaceSummary[] | undefined): boolean {
	return (
		workspaces?.some((workspace) => workspace.sessions.some((session) => session.statusReadiness === "checking")) ??
		false
	);
}
const reportedUnknownSessionFields = new Set<string>();

function reportUnknownSessionField(field: "status" | "activity", value?: string): void {
	const reason = value ? "unrecognized" : "missing";
	const key = `${field}:${reason}`;
	if (reportedUnknownSessionFields.has(key)) return;
	reportedUnknownSessionFields.add(key);
	void captureRendererEvent("ao.renderer.session_state_unknown", {
		field,
		reason,
	});
}

export function toLocalWorkspaceSession(
	session: components["schemas"]["ControllersSessionView"],
	workspaceId: string,
	workspaceName: string,
): WorkspaceSession {
	const status = toSessionStatus(session.status, session.isTerminated);
	const scmStatus = session.scmStatus ? toSessionStatus(session.scmStatus) : undefined;
	const kanbanColumn = toKanbanColumn(session.kanbanColumn, status);
	const activity = toSessionActivity(session.activity);
	if (status === "unknown") reportUnknownSessionField("status", session.status);
	if (!activity || activity.state === "unknown") reportUnknownSessionField("activity", session.activity?.state);
	return {
		id: session.id,
		url: session.url,
		terminalHandleId: session.terminalHandleId,
		terminalGeneration: session.terminalGeneration,
		workspaceId,
		workspaceName,
		title: session.terminalTitle ?? session.displayName ?? session.issueId ?? session.id,
		issueId: session.issueId,
		provider: toAgentProvider(session.harness),
		roleAgent: session.roleAgent ? toAgentProvider(session.roleAgent) : undefined,
		model: session.model,
		effort: session.effort,
		reviewerHarness: toReviewerHarnessId(session.reviewerHarness),
		reviewerConfig: session.reviewerConfig
			? {
					model: session.reviewerConfig.model ?? undefined,
					mode: session.reviewerConfig.mode ?? undefined,
					effort: session.reviewerConfig.effort ?? undefined,
					permissions: session.reviewerConfig.permissions ?? undefined,
				}
			: undefined,
		autoReviewEnabled: session.autoReviewEnabled ?? false,
		kind: session.kind === "orchestrator" ? "orchestrator" : session.kind === "worker" ? "worker" : undefined,
		// Carried through verbatim: the session surface must render from
		// the mode this session was created with, not from the current default.
		mode: session.mode === "chat" ? "chat" : "tui",
		branch: session.branch || undefined,
		status,
		scmStatus,
		kanbanColumn,
		displayStatus: session.displayStatus || undefined,
		provisionState: session.provisionState,
		...(typeof session.workspacePublished === "boolean" ? { workspacePublished: session.workspacePublished } : {}),
		provisionError: session.provisionError || undefined,
		provisionSteps: session.provisionSteps?.map((step) => ({
			id: step.id,
			status: step.status,
			startedAt: step.startedAt ?? undefined,
			endedAt: step.endedAt ?? undefined,
		})),
		branchState: session.branchState,
		branchNaming: session.branchNaming,
		staleBinary: session.staleBinary ? { version: session.staleBinary.version, since: session.staleBinary.since, switchFailedAt: session.staleBinary.switchFailedAt ?? undefined } : undefined,
		isTerminated: session.isTerminated,
		workspaceCleanup: session.workspaceCleanup,
		needsResume: session.needsResume,
		workspaceCleanupReportOnly: session.workspaceCleanupReportOnly,
		terminateOnPrMerge: session.terminateOnPrMerge ?? (session.kind === "worker"),
		autoInjectReview: session.autoInjectReview ?? true,
		autoInjectCI: session.autoInjectCI ?? true,
		...(session.movedTo ? { movedTo: { orgId: session.movedTo.orgId, sessionId: session.movedTo.sessionId, at: session.movedTo.at } } : {}),
		...(session.moveStarted ? { moveStarted: session.moveStarted } : {}),
		...(session.ownerName ? { ownerName: session.ownerName } : {}),
		...(session.cloudOrigin ? { cloudOrigin: session.cloudOrigin } : {}),
		...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		lastUserMessageAt: session.lastUserMessageAt ?? undefined,
		lastInteractionAt: session.lastInteractionAt ?? undefined,
		replyAt: session.replyAt ?? undefined,
		readAt: session.readAt ?? undefined,
		unread: session.unread,
		latestMessage: session.latestMessage || undefined,
		activity,
		previewUrl: session.previewUrl,
		previewRevision: session.previewRevision,
		isPinned: session.isPinned ?? false,
		pinnedAt: session.pinnedAt ?? undefined,
		prs: (session.prs ?? []).map(toPullRequestFacts),
		outputType: session.outputType,
		...(session.requestedOutput ? { requestedOutput: session.requestedOutput } : {}),
		artifactFiles: session.artifactFiles?.map(toSessionArtifact),
		...(session.artifactDeleteKeepsOtherFiles ? { artifactDeleteKeepsOtherFiles: true } : {}),
	};
}

// e2e seam (dev:web only): the Playwright fake-agent harness injects
// `window.__aoFakeAgent` (see e2e/support/fake-bridge.ts) to drive a
// deterministic, mutable session timeline off the SSE refetch path. Compiled
// out of the packaged build — the packaged renderer never sets VITE_NO_ELECTRON
// and always hits the real daemon.
type FakeAgentSeam = { snapshot: () => WorkspaceSummary[] };

class DaemonNotReadyError extends Error {
	get code(): string {
		return "DAEMON_NOT_READY_ERROR";
	}
	constructor() {
		super("Orchestrator daemon API is not ready");
		markApiError(this);
	}
}

async function fetchWorkspaces(): Promise<WorkspaceSummary[]> {
	// A rename confirmed while this read is out shows over what it returns.
	const readStartedAt = renameReadStarted();
	if (usesPreviewWorkspaceData) {
		const fake =
			typeof window !== "undefined"
				? (window as unknown as { __aoFakeAgent?: FakeAgentSeam }).__aoFakeAgent
				: undefined;
		const snapshot = applyOptimisticProjectRemovals(fake ? fake.snapshot() : previewSample === "v2" ? mockV2Workspaces : mockWorkspaces);
		return applyOptimisticWorkspacePins(applyOptimisticSessionTitles(applyOptimisticSessionKills(snapshot) ?? snapshot, readStartedAt));
	}
	if (!hasTrustedApiBaseUrl()) {
		throw new DaemonNotReadyError();
	}

	const [{ data: projectsData, error: projectsError }, { data: sessionsData, error: sessionsError }] =
		await Promise.all([apiClient.GET("/api/v1/projects"), apiClient.GET("/api/v1/sessions")]);

	if (projectsError || sessionsError) {
		throw projectsError ?? sessionsError;
	}

	const sessions = sessionsData?.sessions ?? [];
	const standaloneName = standaloneWorkspaceName();
	const projects = (projectsData?.projects ?? []).map((project) => {
		const kind = toProjectKind(project.kind);
		return {
			id: project.id,
			name: project.name,
			kind,
			path: project.path,
			repoKey: project.repoKey || undefined,
			currentRepoKey: project.currentRepoKey || undefined,
			intakeMovePending: project.intakeMovePending,
			repo: project.repo || undefined,
			folderMissing: project.folderMissing,
			autoSpawnPauses: project.autoSpawnPauses,
			...(project.rootManaged ? { rootManaged: true } : {}),
			identity: project.identity,
			orchestratorAgent: project.orchestratorAgent ? toAgentProvider(project.orchestratorAgent) : undefined,
			sessions: sessions
				.filter((session) => session.projectId === project.id)
				.map((session) => toWorkspaceSession(session, project)),
		};
	});
	const standalone = standaloneWorkspace(
		sessions
			.filter((session) => !session.projectId)
			.map((session) => toLocalWorkspaceSession(session, STANDALONE_WORKSPACE_ID, standaloneName)),
	);
	// A project the user just removed stays gone while the daemon tears it down.
	const workspaces = applyOptimisticProjectRemovals(
		standalone.sessions.length > 0 ? placeStandaloneWorkspaceLast([...projects, standalone]) : projects,
	);
	// Pending optimistic kills must survive CDC/refetch while the daemon kill is in flight.
	return applyOptimisticWorkspacePins(applyOptimisticSessionTitles(applyOptimisticSessionKills(workspaces) ?? workspaces, readStartedAt));
}

async function fetchRemoteProjects(hostId: string) {
	const { data, error, response } = await clientForHost(hostId).GET("/api/v1/projects").catch((cause: unknown) => {
		recheckRemoteHost(hostId);
		throw cause;
	});
	if (error) {
		recheckRemoteHost(hostId, response.status);
		throw error;
	}
	noteRemoteHostAnswered(hostId);
	return data?.projects ?? [];
}

async function fetchRemoteSessions(hostId: string) {
	const readStartedAt = renameReadStarted();
	const { data, error, response } = await clientForHost(hostId).GET("/api/v1/sessions").catch((cause: unknown) => {
		recheckRemoteHost(hostId);
		throw cause;
	});
	if (error) {
		recheckRemoteHost(hostId, response.status);
		throw error;
	}
	noteRemoteHostAnswered(hostId);
	const listed = data?.sessions ?? [];
	const raw = listed.flatMap((session) =>
		(session.artifactFiles ?? []).flatMap((artifact) => (artifact.rawUrl ? [{ sessionId: session.id, sourceUrl: artifact.rawUrl }] : [])),
	);
	const proxied = raw.length > 0 ? await aoBridge.remotes.previewUrls(hostId, raw) : [];
	let next = 0;
	const sessions = listed.map((session) => ({
		...session,
		artifactFiles: (session.artifactFiles ?? []).map((artifact) => ({
			...artifact,
			rawUrl: artifact.rawUrl ? proxied[next++] : undefined,
			// The remote daemon's inline origin is a localhost name, which here
			// would mean this computer; a remote chat shows no frame anyway.
			inlineUrl: undefined,
		})),
	}));
	return applyOptimisticPins(applyOptimisticSessionViewTitles(sessions, hostId, readStartedAt), hostId);
}

function toRemoteWorkspaces(
	hostId: string,
	remoteProjects: Awaited<ReturnType<typeof fetchRemoteProjects>>,
	sessions: Awaited<ReturnType<typeof fetchRemoteSessions>>,
): WorkspaceSummary[] {
	const projects: WorkspaceSummary[] = remoteProjects.map((project) => ({
		hostId,
		id: project.id,
		name: project.name,
		kind: toProjectKind(project.kind),
		path: project.path,
		repoKey: project.repoKey || undefined,
		currentRepoKey: project.currentRepoKey || undefined,
		intakeMovePending: project.intakeMovePending,
		repo: project.repo || undefined,
		folderMissing: project.folderMissing,
		autoSpawnPauses: project.autoSpawnPauses,
		...(project.rootManaged ? { rootManaged: true } : {}),
		identity: project.identity,
		orchestratorAgent: project.orchestratorAgent ? toAgentProvider(project.orchestratorAgent) : undefined,
		sessions: sessions.filter((session) => session.projectId === project.id).map((session) => ({
			...toWorkspaceSession(session, project),
			hostId,
		})),
	}));
	const standalone = sessions.filter((session) => !session.projectId).map((session) => ({
		...toWorkspaceSession(session, { id: STANDALONE_WORKSPACE_ID, name: standaloneWorkspaceName() }),
		hostId,
	}));
	if (standalone.length > 0) projects.push({
		hostId,
		id: STANDALONE_WORKSPACE_ID,
		name: standaloneWorkspaceName(),
		kind: STANDALONE_PROJECT_KIND,
		path: "Not attached to a project",
		sessions: standalone,
	});
	const kept = applyOptimisticProjectRemovals(projects);
	return applyOptimisticSessionKills(kept) ?? kept;
}

export function cachedRemoteWorkspaces(queryClient: QueryClient, hostId: string): WorkspaceSummary[] | undefined {
	const projects = queryClient.getQueryData<Awaited<ReturnType<typeof fetchRemoteProjects>>>(remoteProjectsQueryKey(hostId));
	const sessions = queryClient.getQueryData<Awaited<ReturnType<typeof fetchRemoteSessions>>>(remoteSessionsQueryKey(hostId));
	return projects && sessions ? toRemoteWorkspaces(hostId, projects, sessions) : undefined;
}

/** A machine's project list as last read: the same array until a read changes it. */
export function cachedRemoteProjects(queryClient: QueryClient, hostId: string) {
	return queryClient.getQueryData<Awaited<ReturnType<typeof fetchRemoteProjects>>>(remoteProjectsQueryKey(hostId));
}

/** The running orchestrator of a project on another machine, from its lists as last read. */
export function cachedRemoteOrchestrator(queryClient: QueryClient, hostId: string, projectId: string): WorkspaceSession | undefined {
	const workspace = cachedRemoteWorkspaces(queryClient, hostId)?.find((candidate) => candidate.id === projectId);
	return workspace ? newestActiveOrchestrator(workspace.sessions) : undefined;
}

function cachedRemoteReadAt(queryClient: QueryClient, hostId: string): number | undefined {
	const projectsAt = queryClient.getQueryState(remoteProjectsQueryKey(hostId))?.dataUpdatedAt;
	const sessionsAt = queryClient.getQueryState(remoteSessionsQueryKey(hostId))?.dataUpdatedAt;
	return projectsAt && sessionsAt ? Math.min(projectsAt, sessionsAt) : undefined;
}

// Kept lists restored from disk can land after the first render, when initialData has already run.
function useSeedRemoteWorkspaces(queryClient: QueryClient, hostId: string | undefined) {
	useEffect(() => {
		if (!hostId) return;
		const key = remoteWorkspaceQueryKey(hostId);
		const seed = () => {
			if (queryClient.getQueryData(key) !== undefined) return;
			const data = cachedRemoteWorkspaces(queryClient, hostId);
			if (data) queryClient.setQueryData(key, data, { updatedAt: cachedRemoteReadAt(queryClient, hostId) });
		};
		seed();
		return queryClient.getQueryCache().subscribe((event) => {
			const [scope, host] = event.query.queryKey;
			if (event.type === "updated" && scope === key[0] && host === hostId && event.query.queryKey.length > key.length) seed();
		});
	}, [hostId, queryClient]);
}

async function fetchRemoteWorkspaces(hostId: string): Promise<WorkspaceSummary[]> {
	// Checked once both reads are in: a rename that starts and lands while the
	// project list is still loading must not lose to the session list read first.
	const readStartedAt = renameReadStarted();
	const [projects, sessions] = await Promise.all([fetchRemoteProjects(hostId), fetchRemoteSessions(hostId)]);
	return applyOptimisticWorkspacePins(applyOptimisticSessionTitles(toRemoteWorkspaces(hostId, projects, sessions), readStartedAt));
}

queryClient.setQueryDefaults(["remote-workspaces"], {
	queryFn: ({ queryKey: [, hostId, list] }): Promise<unknown> => {
		if (typeof hostId !== "string" || !hostId) throw new AoError("REMOTE_WORKSPACES_HOST_MISSING", "Unable to load this computer's projects");
		if (list === "projects") return fetchRemoteProjects(hostId);
		if (list === "sessions") return fetchRemoteSessions(hostId);
		return fetchRemoteWorkspaces(hostId);
	},
});

// Shared so route loaders can prefetch via queryClient.ensureQueryData (paired
// with the router's defaultPreload: "intent") and the hook reads the same cache.
// No refetchInterval here: every observer that carries one runs its own timer,
// and timers started at different mount times do not dedupe. With ~18
// subscribers that meant several /projects + /sessions fetches per tick.
// useWorkspacePolling() is the single owner of the interval.
/**
 * Structural sharing for workspace snapshots that also preserves identity
 * across sub-minute heartbeat timestamp ticks (`updatedAt` / `lastActivityAt`)
 * on already-working worker sessions when every other field and session order
 * are unchanged. Without this, working agents ticking activity timestamps every
 * second force ShellLayout, Sidebar, SessionView, and every subscriber to
 * re-render even though nothing user-visible changed.
 */
/** Whether two session activities match on every field except `lastActivityAt`. */
export function sameActivityIgnoringClock(
	prev: WorkspaceSession["activity"],
	next: WorkspaceSession["activity"],
): boolean {
	if (prev === next) return true;
	if (!prev || !next) return false;
	const prevKeys = Object.keys(prev) as (keyof NonNullable<WorkspaceSession["activity"]>)[];
	const nextKeys = Object.keys(next) as (keyof NonNullable<WorkspaceSession["activity"]>)[];
	if (prevKeys.length !== nextKeys.length) return false;
	for (const key of prevKeys) {
		if (key === "lastActivityAt") continue;
		if (!Object.is(prev[key], next[key])) return false;
	}
	return true;
}

// Sessions with a pending Stop request need fresh `activity.lastActivityAt`
// updates immediately (even within the same `updatedAt` minute) so the Stop
// control re-enables as soon as new activity arrives after a stop attempt.
const stopRequestedSessions = new Set<string>();

export function noteSessionStopRequested(sessionId: string): void {
	stopRequestedSessions.add(sessionId);
}

function sameWorkingSessionWithinMinute(prev: WorkspaceSession, next: WorkspaceSession): boolean {
	if (prev === next) return true;
	if (prev.id !== next.id || prev.kind !== "worker" || next.kind !== "worker") return false;
	if (prev.status !== "working" || next.status !== "working") {
		stopRequestedSessions.delete(next.id);
		return false;
	}
	if (stopRequestedSessions.has(next.id) && prev.activity?.lastActivityAt !== next.activity?.lastActivityAt) {
		stopRequestedSessions.delete(next.id);
		return false;
	}
	const prevMin = Math.floor((Date.parse(prev.updatedAt) || 0) / 60_000);
	const nextMin = Math.floor((Date.parse(next.updatedAt) || 0) / 60_000);
	if (prevMin !== nextMin) return false;
	const prevKeys = Object.keys(prev) as (keyof WorkspaceSession)[];
	const nextKeys = Object.keys(next) as (keyof WorkspaceSession)[];
	if (prevKeys.length !== nextKeys.length) return false;
	for (const key of prevKeys) {
		if (key === "updatedAt") continue;
		if (key === "activity") {
			if (!sameActivityIgnoringClock(prev.activity, next.activity)) return false;
			continue;
		}
		if (!Object.is(prev[key], next[key])) return false;
	}
	return true;
}

function isWorkspaceSummary(value: unknown): value is WorkspaceSummary {
	return typeof value === "object" && value !== null && Array.isArray((value as WorkspaceSummary).sessions);
}

function sameWorkspaceShell(prev: WorkspaceSummary, next: WorkspaceSummary): boolean {
	const prevKeys = Object.keys(prev) as (keyof WorkspaceSummary)[];
	const nextKeys = Object.keys(next) as (keyof WorkspaceSummary)[];
	if (prevKeys.length !== nextKeys.length) return false;
	for (const key of prevKeys) {
		if (key === "sessions") continue;
		if (!Object.is(prev[key], next[key])) return false;
	}
	return true;
}

function keepStableWorkspaces(oldData: unknown, newData: unknown): unknown {
	const shared = replaceEqualDeep(oldData, newData);
	if (!Array.isArray(oldData) || !Array.isArray(shared) || oldData.length !== shared.length) {
		return shared;
	}
	let anyWorkspaceChanged = false;
	const nextWorkspaces = shared.map((nextWs: unknown, wi: number) => {
		const prevWs = oldData[wi];
		if (prevWs === nextWs) return nextWs;
		if (!isWorkspaceSummary(prevWs) || !isWorkspaceSummary(nextWs)) {
			anyWorkspaceChanged = true;
			return nextWs;
		}
		if (!sameWorkspaceShell(prevWs, nextWs) || prevWs.sessions.length !== nextWs.sessions.length) {
			anyWorkspaceChanged = true;
			return nextWs;
		}
		let anySessionChanged = false;
		const nextSessions = nextWs.sessions.map((nextSess, si) => {
			const prevSess = prevWs.sessions[si];
			if (prevSess && sameWorkingSessionWithinMinute(prevSess, nextSess)) return prevSess;
			anySessionChanged = true;
			return nextSess;
		});
		if (!anySessionChanged) return prevWs;
		anyWorkspaceChanged = true;
		return { ...nextWs, sessions: nextSessions };
	});
	return anyWorkspaceChanged ? nextWorkspaces : oldData;
}

export const workspaceQueryOptions = {
	queryKey: workspaceQueryKey,
	queryFn: fetchWorkspaces,
	structuralSharing: keepStableWorkspaces,
	// Retrying before the daemon is up only parks the query in a 1s backoff.
	// Fetches started meanwhile (the ready-time invalidation, the shell's startup
	// fetch) join that backoff instead of running, which held the first
	// /projects + /sessions about 0.75s past "daemon listening" on cold launch.
	// Fail fast instead; the daemon status change refetches.
	retry: (failureCount: number, error: Error) => !(error instanceof DaemonNotReadyError) && failureCount < 1,
	// The poll below and event invalidations keep this fresh. A finite staleTime
	// (10 s, under the 15 s poll) made every subscriber arm a timer after each
	// fetch that fired before the next one, for data that had not changed. With
	// Infinity TanStack arms none; a mount or a return to the window still
	// refetches data older than 10 s, as the finite staleTime did on mount.
	staleTime: Number.POSITIVE_INFINITY,
	refetchOnMount: refetchWhenOlderThan(10_000),
	refetchOnWindowFocus: refetchWhenOlderThan(10_000),
};

export const workspaceRefetchInterval = (query: Query<WorkspaceSummary[]>) => {
	if (workspaceStatusesChecking(query.state.data)) return 300;
	return getEventsConnectionState() === "connected" ? 60_000 : 15_000;
};

/**
 * Drives the workspace poll from one place. Mounted once by the shell; it never
 * re-renders its host (notifyOnChangeProps: []), it only keeps the timer.
 */
export function useWorkspacePolling(enabled = true) {
	useQuery({ ...workspaceQueryOptions, refetchInterval: workspaceRefetchInterval, notifyOnChangeProps: [], enabled });
}

// Cloud projects are a separate query so a control-plane failure can never
// break the local list: on error TanStack keeps this query's last known data,
// and until the first successful fetch the merge below simply omits cloud
// items. Invalidated by the cloud create flow (CreateProjectFlow).
export const cloudProjectsQueryKey = ["cloud-projects"] as const;
export const cloudSessionsQueryKey = ["cloud-sessions"] as const;
export const sharedCloudWorkspacesQueryKey = ["cloud-shared-workspaces"] as const;

/**
 * Refreshes the cloud sessions list, the sessions shared from other
 * organizations and the direct session lookups. A view that learns a session's
 * worker connected calls it, so the session reads as connected at once instead
 * of after its list's next poll.
 */
export function refreshCloudSessionLifecycle(queryClient: QueryClient): Promise<void> {
	return Promise.all([
		queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey }),
		queryClient.invalidateQueries({ queryKey: sharedCloudWorkspacesQueryKey }),
		queryClient.invalidateQueries({ queryKey: ["cloud-session"] }),
	]).then(() => undefined);
}

/**
 * Adds a session the desktop just created to the sessions list, when it runs
 * on Freestyle or boat, so its view opens on the in-place start instead of the
 * startup screen shown while a session it does not know yet resolves. Other
 * providers (Coder) are left to the next list refresh, so their start is
 * unchanged.
 */
/**
 * Adds a standalone agent's project the desktop just created to the projects
 * list, so its session, listed under that project, shows in the Scratchpad and
 * opens at once rather than after the list's next read.
 */
export function seedCreatedStandaloneAgent(queryClient: QueryClient, baseUrl: string, orgId: string, project: CloudCpProject): void {
	queryClient.setQueryData<CloudCpProject[]>([...cloudProjectsQueryKey, baseUrl, orgId], (current) =>
		current === undefined || current.some((candidate) => candidate.id === project.id) ? current : [...current, project]);
}

/** Cloud projects opened by link that the first page of the list may not hold, by control plane, account and org. */
const linkedCloudProjects = new Map<string, Map<string, CloudCpProject>>();
const linkedKey = (baseUrl: string, userId: string, orgId: string) => JSON.stringify([baseUrl, userId, orgId]);

/**
 * Keeps a Cloud project opened by link in the projects list for the rest of
 * this run, so its board has it even when the list's first page leaves it out.
 */
export function retainLinkedCloudProject(queryClient: QueryClient, baseUrl: string, userId: string, orgId: string, project: CloudCpProject): void {
	const key = linkedKey(baseUrl, userId, orgId);
	linkedCloudProjects.set(key, new Map(linkedCloudProjects.get(key)).set(project.id, project));
	seedCreatedStandaloneAgent(queryClient, baseUrl, orgId, project);
}

/**
 * The projects opened by link that this read of the list left out, each read
 * again so it carries what was saved since. One gone or no longer shared is
 * forgotten; one that can't be read now keeps what was read before. Reads land
 * in the live registry, so a project opened by link meanwhile stays listed.
 */
async function readLinkedCloudProjects(client: CloudCpClient, key: string, orgId: string, fetched: readonly CloudCpProject[]): Promise<CloudCpProject[]> {
	const retained = linkedCloudProjects.get(key);
	if (!retained) return [];
	const listed = new Map(fetched.map((project) => [project.id, project]));
	for (const id of retained.keys()) {
		const seen = listed.get(id);
		if (seen) retained.set(id, seen);
	}
	await Promise.all([...retained.values()].filter((project) => !listed.has(project.id)).map(async (project) => {
		try {
			const { project: fresh } = await client.getProject(orgId, project.id);
			linkedCloudProjects.get(key)?.set(fresh.id, fresh);
		} catch (error) {
			if (error instanceof CloudCpError && (error.status === 404 || error.status === 403)) linkedCloudProjects.get(key)?.delete(project.id);
		}
	}));
	return [...(linkedCloudProjects.get(key)?.values() ?? [])].filter((project) => !listed.has(project.id));
}

/** Forgets the projects opened by link; tests start from none. */
export function forgetLinkedCloudProjects(): void {
	linkedCloudProjects.clear();
}

export function seedCreatedFreestyleSession(queryClient: QueryClient, baseUrl: string, orgId: string, session: CloudCpSession): void {
	if (!startsInPlace(session.sandboxProvider)) return;
	queryClient.setQueryData<CloudCpSession[]>([...cloudSessionsQueryKey, baseUrl, orgId], (current) =>
		current === undefined || current.some((candidate) => candidate.id === session.id) ? current : [...current, session]);
	// An unloaded list stays unloaded; the view's own lookup of this session starts in place.
	queryClient.setQueryData<CloudCpSession | undefined>(["cloud-session", baseUrl, orgId, session.id], (current) => current ?? session);
}

// Maps one control-plane session onto the board's session shape. Cloud sessions
// carry the same status/activity/harness vocabulary as local ones, so the same
// product-ui mappers apply; fields with no cloud analogue take safe defaults.
export function toCloudWorkspaceSession(
	session: CloudCpSession,
	project: Pick<CloudCpProject, "id" | "displayName" | "orchestratorMode">,
	orgId: string,
): WorkspaceSession {
	const kind = session.kind === "orchestrator" ? "orchestrator" : "worker";
	return {
		id: session.id,
		url: cloudSessionWebLink(session.projectId, session.id, orgId),
		// The terminal pane only mounts for a session that has a terminal handle.
		// A cloud session's PTY is addressed by the session id over its ticketed
		// CP WebSocket, so the session id is its handle.
		terminalHandleId: session.id,
		// The worker epoch advances on every fresh worker connection (resume from
		// idle-pause, restore, re-provision). Folding it into the terminal
		// generation makes the terminal pane re-mint against the new epoch and
		// attach to the live agent, instead of clinging to the previous epoch's
		// exited terminal (the "connected but TERMINAL ENDED / can't type" loop,
		// which then idle-pauses the session again because nothing attached).
		// Stable within an epoch, so it does not churn the pane between resumes.
		terminalGeneration: session.workerEpoch ? String(session.workerEpoch) : undefined,
		workspaceId: project.id,
		workspaceName: project.displayName,
		title: session.displayName || session.id,
		// The caller's own pin; older control planes send none.
		isPinned: session.pinned ?? false,
		pinnedAt: session.pinnedAt,
		readAt: session.readAt,
		provider: toAgentProvider(session.harness),
		reviewerHarness: toReviewerHarnessId(session.reviewerHarness),
		autoReviewEnabled: session.autoReviewEnabled ?? false,
		kind,
		mode: session.interfaceMode ?? "tui",
		branch: session.branch || undefined,
		status: toSessionStatus(session.status, session.isTerminated),
		// The lane and card phrase the control plane derived with the same
		// reducer the local daemon runs. Without them (an older control plane,
		// or a response that did not read the session's pull requests) the board
		// places the session from its status, as before.
		...(session.kanbanColumn && isKanbanColumn(session.kanbanColumn) ? { kanbanColumn: session.kanbanColumn } : {}),
		...(session.displayStatus ? { displayStatus: session.displayStatus } : {}),
		isTerminated: session.isTerminated,
		autoInjectCI: session.autoInjectCI ?? true,
		autoInjectReview: session.autoInjectReview ?? true,
		terminateOnPrMerge: session.terminateOnPrMerge ?? true,
		...(session.ownerName ? { ownerName: session.ownerName } : {}),
		...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
		runtimeConnected: session.runtimeConnected,
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		activity: toSessionActivity({ state: session.activityState }),
		prs: (session.prs ?? []).map((pr) => ({
			url: pr.url,
			number: pr.number,
			state: pr.state as PRState,
			ci: pr.ci,
			review: pr.review,
			mergeability: pr.mergeability,
			failingChecks: pr.failingChecks,
			reviewComments: pr.reviewComments,
			updatedAt: pr.updatedAt,
		})),
		// Marks this as a control-plane session so the terminal opens against the
		// CP (ticket + sandbox WebSocket) instead of the local daemon mux.
		cloud: {
			orgId,
			...(project.orchestratorMode === "v2" && kind === "orchestrator" ? { orchestratorV2: true as const } : {}),
			permissionMode: session.mode === "read-only" || session.mode === "standard" || session.mode === "trusted" ? session.mode : undefined,
			...(session.currentApprovalMode ? { currentApprovalMode: session.currentApprovalMode } : {}),
			sandboxProvider: session.sandboxProvider,
			desiredState: session.desiredState,
			observedState: session.observedState,
			runtimeState: session.runtimeState,
			runtimeError: session.runtimeError,
			...(session.pausedReason ? { pausedReason: session.pausedReason } : {}),
			...(session.pausedResetsAt ? { pausedResetsAt: session.pausedResetsAt } : {}),
			...(typeof session.pausedAutoResume === "boolean" ? { pausedAutoResume: session.pausedAutoResume } : {}),
			startupError: session.startupError,
			coderWorkspaceUrl: session.coderWorkspaceUrl,
			...(session.compute ? { compute: session.compute } : {}),
			...(session.movedAway ? { movedAway: true as const } : {}),
			...(session.workerEpoch ? { workerEpoch: session.workerEpoch } : {}),
			...(session.requestedBy ? { requestedBy: session.requestedBy } : {}),
			...(session.createdByUserId ? { createdByUserId: session.createdByUserId } : {}),
			...(session.automationRunId ? { automationRunId: session.automationRunId } : {}),
			...(session.agentUsageLimit ? { agentUsageLimit: session.agentUsageLimit } : {}),
			...(session.sideChats ? { sideChats: session.sideChats } : {}),
		},
		outputType: session.outputType,
		requestedOutput: session.requestedOutput,
		// The list route sends only a count; useCloudSessionsQuery fills in the
		// files from each session's own artifact list query. File URLs come from a short-lived access prefix when a file is
		// opened (useCloudArtifactAccess), not from the list.
		artifactFiles: session.artifactFiles?.map((file) => ({
			...(file.id ? { id: file.id } : {}),
			kind: file.kind,
			name: file.name,
			path: file.path,
			size: file.size,
			updatedAt: file.updatedAt,
			registered: file.registered,
			...(file.previousPaths?.length ? { previousPaths: file.previousPaths } : {}),
			...(file.sha256 ? { sha256: file.sha256 } : {}),
		})),
		...((session.artifactCount ?? 0) > 0 && !session.artifactFiles && !session.artifactFilesError ? { artifactFilesPending: true } : {}),
		...((session.artifactCount ?? 0) > 0 && !session.artifactFiles && session.artifactFilesError ? { artifactFilesError: true } : {}),
	};
}

export function toCloudWorkspace(project: CloudCpProject, sessions: CloudCpSession[], orgId: string): WorkspaceSummary {
	// A cloud workspace's repositories are all its own, side by side in one
	// folder, the way a local workspace lists its child repositories.
	const workspace = isCloudWorkspaceProject(project);
	return {
		id: project.id,
		cloudOrgId: orgId,
		name: project.displayName,
		kind: "cloud",
		...(workspace
			? {
				cloudLayout: CLOUD_WORKSPACE_LAYOUT,
				workspaceRepos: projectRepositoryUrls(project).map((url) => ({ name: repoDirName(url), relativePath: repoDirName(url), repo: url })),
			}
			: {}),
		...(project.standaloneAgent ? { standaloneAgent: true } : {}),
		// How Orchestrator V2 shows the project's orchestrator, from a control
		// plane that offers orchestrators.
		...(project.identity && !project.standaloneAgent ? { identity: project.identity } : {}),
		...(project.orchestratorMode ? { cloudOrchestratorMode: project.orchestratorMode } : {}),
		...(project.createdByUserId ? { cloudCreatedByUserId: project.createdByUserId } : {}),
		...(project.privateOrchestrator ? { cloudPrivateOrchestrator: true } : {}),
		...(project.repositoryUrl && !project.standaloneAgent ? { repo: project.repositoryUrl } : {}),
		// Cloud projects run in control-plane sandboxes; there is no local folder.
		path: "",
		sessions: sessions
			.filter((session) => session.projectId === project.id)
			.map((session) => toCloudWorkspaceSession(session, project, orgId)),
	};
}

type WorkspaceSubscriptionOptions = {
	subscribed?: boolean;
	enabled?: boolean;
	includeCloud?: boolean;
};

// How long sightings of unknown projects are gathered into one project-list
// refetch.
export const UNKNOWN_CLOUD_PROJECT_REFETCH_DEBOUNCE_MS = 500;

type UnknownProjectRefetches = { asked: Set<string>; timers: Map<string, ReturnType<typeof setTimeout>> };
// Per query client, so each client (and each test's) starts afresh.
const unknownProjectRefetches = new WeakMap<QueryClient, UnknownProjectRefetches>();

/**
 * Refetches the cloud project list when a cloud session (from the session
 * list, a session lookup, or a session's events) belongs to a project the
 * cached list does not have: one created elsewhere (the API, another device,
 * an automation) since the list was fetched, which nothing else refetches.
 * Without it the project and its sessions stay out of the sidebar and the
 * board until a reload. Each unknown project asks once per org, and the
 * sightings within UNKNOWN_CLOUD_PROJECT_REFETCH_DEBOUNCE_MS make one refetch,
 * so a project the list never returns (past its first page) cannot loop. A
 * list not fetched yet is left alone: its own fetch brings the project.
 */
export function refetchCloudProjectsForUnknownSessions(
	queryClient: QueryClient,
	baseUrl: string,
	orgId: string,
	sessions: ReadonlyArray<Pick<CloudCpSession, "projectId">>,
): boolean {
	const queryKey = [...cloudProjectsQueryKey, baseUrl, orgId];
	const projects = queryClient.getQueryData<CloudCpProject[]>(queryKey);
	if (projects === undefined) return false;
	const known = new Set(projects.map((project) => project.id));
	let state = unknownProjectRefetches.get(queryClient);
	if (!state) {
		state = { asked: new Set(), timers: new Map() };
		unknownProjectRefetches.set(queryClient, state);
	}
	let unknown = false;
	for (const { projectId } of sessions) {
		const marker = `${baseUrl}|${orgId}|${projectId}`;
		if (!projectId || known.has(projectId) || state.asked.has(marker)) continue;
		state.asked.add(marker);
		unknown = true;
	}
	if (!unknown) return false;
	const timerKey = `${baseUrl}|${orgId}`;
	if (!state.timers.has(timerKey)) {
		const timers = state.timers;
		timers.set(timerKey, setTimeout(() => {
			timers.delete(timerKey);
			void queryClient.invalidateQueries({ queryKey, exact: true });
		}, UNKNOWN_CLOUD_PROJECT_REFETCH_DEBOUNCE_MS));
	}
	return true;
}

/** Reads again on its own a list that is not polled, while it could not be read. */
const FAILED_READ_RETRY_MS = 15_000;
const retryFailedRead = (query: { state: { status: string } }) => (query.state.status === "error" ? FAILED_READ_RETRY_MS : false);

export function useCloudProjectsQuery(options: WorkspaceSubscriptionOptions = {}) {
	const { client, ready, baseUrl, userId } = useCloudCp(options.enabled !== false);
	const { org } = useCloudOrg(options.enabled !== false);
	const orgId = org?.id;
	return useQuery({
		queryKey: [...cloudProjectsQueryKey, baseUrl, orgId ?? ""],
		enabled: options.enabled !== false && ready && orgId !== undefined,
		subscribed: options.subscribed,
		retry: 1,
		// Projects change rarely and are not polled; returning to the app picks up
		// one made elsewhere meanwhile, as the cloud org and offering do.
		refetchOnWindowFocus: true,
		refetchInterval: retryFailedRead,
		queryFn: async (): Promise<CloudCpProject[]> => {
			if (orgId === undefined) return [];
			// First page only (control-plane max page size); pagination UI is a
			// later phase alongside cloud sessions. Every standalone agent is a
			// project of its own, so the projects and the agents are read apart:
			// many agents would otherwise page the projects out. A control plane
			// without agents lists every project in both, once each here.
			const [projects, agents] = await Promise.all([
				client.listProjects(orgId, { limit: 100, standaloneAgents: "exclude" }),
				client.listProjects(orgId, { limit: 100, standaloneAgents: "only" }),
			]);
			const listed = new Set(projects.items.map((project) => project.id));
			const fetched = [...projects.items, ...agents.items.filter((project) => !listed.has(project.id))];
			const linked = await readLinkedCloudProjects(client, linkedKey(baseUrl, userId, orgId), orgId, fetched);
			// The control plane archives a removed project after answering, so it
			// can still list one the user just removed.
			return [...fetched, ...linked]
				.filter((project) => !isOptimisticallyRemovedProject(project.id, undefined, true));
		},
	});
}

/** At most this many cloud artifact lists are read at once. */
const CLOUD_ARTIFACT_LIST_CONCURRENCY = 4;
let cloudArtifactListsRunning = 0;
const cloudArtifactListWaiters: Array<() => void> = [];

async function withCloudArtifactListSlot<T>(read: () => Promise<T>): Promise<T> {
	if (cloudArtifactListsRunning >= CLOUD_ARTIFACT_LIST_CONCURRENCY) {
		await new Promise<void>((resolve) => cloudArtifactListWaiters.push(resolve));
	}
	cloudArtifactListsRunning++;
	try {
		return await read();
	} finally {
		cloudArtifactListsRunning--;
		cloudArtifactListWaiters.shift()?.();
	}
}

/** A cloud session's artifact version: its file count and newest commit time. */
function cloudArtifactVersion(session: CloudCpSession): string {
	return `${session.artifactCount ?? 0}:${session.artifactsUpdatedAt ?? session.updatedAt}`;
}

/** Each query's data and failed-when-idle state. useQueries keeps the array while no query changes. */
function queryResultsState<T>(results: { data?: T; isError: boolean; isFetching: boolean }[]): { data: T | undefined; isError: boolean }[] {
	return results.map((result) => ({ data: result.data, isError: result.isError && !result.isFetching }));
}

export function useCloudSessionsQuery(options: WorkspaceSubscriptionOptions = {}) {
	const { client, ready, baseUrl } = useCloudCp();
	const { org } = useCloudOrg();
	const orgId = org?.id;
	const queryClient = useQueryClient();
	const list = useQuery({
		queryKey: [...cloudSessionsQueryKey, baseUrl, orgId ?? ""],
		enabled: options.enabled !== false && ready && orgId !== undefined,
		subscribed: options.subscribed,
		retry: 1,
		// A provisioning sandbox changes state without a client action, so poll to
		// reflect requested -> running -> ready the same way local sessions stream.
		refetchInterval: 5000,
		queryFn: async (): Promise<CloudCpSession[]> => {
			if (orgId === undefined) return [];
			const readStartedAt = renameReadStarted();
			const keepFolders = cloudFoldersRead(queryClient, orgId);
			const response = await client.listSessions(orgId, { limit: 100 });
			keepFolders(response.folders);
			// Sessions an earlier build started ahead of a brief and never used.
			void cleanUpLegacyPreparedCloudSessions(client, orgId);
			return applyOptimisticCloudSessionTitles(response.items, readStartedAt);
		},
	});
	// The list carries only an artifact count. Each session's files are read in
	// their own query, once per artifact version, without holding up the list.
	// An archived session's are read too: its artifacts stay listed until the
	// person deletes them.
	const withFiles = (list.data ?? []).filter((session) => (session.artifactCount ?? 0) > 0);
	const fileStates = useQueries({
		queries: withFiles.map((session) => ({
			queryKey: cloudArtifactFilesQueryKey(baseUrl, orgId ?? "", session.id, cloudArtifactVersion(session)),
			enabled: orgId !== undefined && options.enabled !== false,
			staleTime: Infinity,
			retry: 1,
			queryFn: ({ signal }: { signal: AbortSignal }) =>
				withCloudArtifactListSlot(async () => (await client.listSessionArtifacts(orgId ?? "", session.id, { signal })).artifacts),
		})),
		// useQueries reads subscribed here, beside queries, never per query.
		subscribed: options.subscribed,
		combine: queryResultsState,
	});
	// A session keeps its last good list while a new version loads or after a
	// failed read, so its Artifacts tab and open file stay.
	const lastFiles = useRef(new Map<string, CloudCpSessionArtifact[]>());
	// A rename in flight shows from the commit that closes its editor.
	const renameVersion = useOptimisticRenamesVersion();
	const data = useMemo(() => {
		if (list.data === undefined) return undefined;
		const read = new Map(withFiles.map((session, index) => [session.id, fileStates[index]] as const));
		return applyOptimisticCloudSessionTitles(list.data.map((session) => {
			const state = read.get(session.id);
			const files = state?.data ?? lastFiles.current.get(session.id);
			if (state?.data) lastFiles.current.set(session.id, state.data);
			if ((session.artifactCount ?? 0) === 0) return session;
			if (files) return { ...session, artifactFiles: files };
			if (state?.isError) return { ...session, artifactFilesError: true };
			return session;
		}));
		// renameVersion is read outside React by applyOptimisticCloudSessionTitles.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [list.data, fileStates, renameVersion]);
	return withQueryFields(list, { data });
}

/** Who shared a project and its sessions, how, and through which team. */
export function workspaceShareOf(items: CloudCpSharedProject[]): WorkspaceShare {
	const source = (item: CloudCpSharedProject): WorkspaceShareSource => ({
		byName: item.sharedByName || undefined,
		byAvatarUrl: item.sharedByAvatarUrl || undefined,
		viaTeamName: item.viaTeamName || undefined,
		grantId: item.grant.id,
		...(item.source ? { source: item.source } : {}),
	});
	const whole = items.find((item) => !item.sessionId);
	const sessions: Record<string, WorkspaceShareSource> = {};
	for (const item of items) {
		if (item.sessionId) sessions[item.sessionId] = source(item);
	}
	const first = whole ?? items[0]!;
	return {
		byName: first.sharedByName || undefined,
		byAvatarUrl: first.sharedByAvatarUrl || undefined,
		viaTeamName: first.viaTeamName || undefined,
		...(whole ? { wholeProject: source(whole) } : {}),
		sessions,
	};
}

/**
 * The team a shared session reaches the person through: its own share's
 * team when it was shared on its own (none when shared directly), else the
 * whole project's.
 */
export function sharedSessionVia(share: WorkspaceShare, sessionId: string): string | undefined {
	const own = share.sessions?.[sessionId];
	return own ? own.viaTeamName : share.wholeProject?.viaTeamName;
}

/**
 * A shared session whose files failed to load is read again after this, not
 * on every refresh of the shared list.
 */
export const SHARED_ARTIFACT_RETRY_MS = 60_000;
const SHARED_WORKSPACE_RETRIES = 1;

/**
 * Per query client, for each shared session: the last files read for it, and
 * the artifact version whose read last failed and when.
 */
const sharedArtifactReads = new WeakMap<QueryClient, {
	last: Map<string, CloudCpSessionArtifact[]>;
	failed: Map<string, { version: string; at: number }>;
	pending: Set<string>;
	inFlight: Set<string>;
	generations: Map<string, number>;
	projectGenerations: Map<string, number>;
}>();

function getSharedArtifactReads(queryClient: QueryClient) {
	let reads = sharedArtifactReads.get(queryClient);
	if (!reads) {
		reads = { last: new Map(), failed: new Map(), pending: new Set(), inFlight: new Set(), generations: new Map(), projectGenerations: new Map() };
		sharedArtifactReads.set(queryClient, reads);
	}
	return reads;
}

function nextSharedArtifactGeneration(reads: ReturnType<typeof getSharedArtifactReads>, key: string) {
	const next = (reads.generations.get(key) ?? 0) + 1;
	reads.generations.set(key, next);
	return next;
}

function sharedArtifactReadKey(baseUrl: string, orgId: string, sessionId: string, userId = "") {
	return `${baseUrl}\n${orgId}\n${sessionId}\n${userId}`;
}

function patchSharedArtifactSession(
	queryClient: QueryClient,
	workspaceKey: readonly unknown[],
	orgId: string,
	sessionId: string,
	update: Partial<Pick<WorkspaceSummary["sessions"][number], "artifactFiles" | "artifactFilesPending" | "artifactFilesError">>,
) {
	queryClient.setQueryData<WorkspaceSummary[]>(workspaceKey, (current) => {
		if (!current) return current;
		let changed = false;
		const next = current.map((workspace) => {
			if (workspace.cloudOrgId !== orgId) return workspace;
			let workspaceChanged = false;
			const sessions = workspace.sessions.map((session) => {
				if (session.id !== sessionId) return session;
				workspaceChanged = true;
				changed = true;
				return { ...session, ...update };
			});
			return workspaceChanged ? { ...workspace, sessions } : workspace;
		});
		return changed ? next : current;
	});
}

function restorePendingSharedArtifactErrors(
	queryClient: QueryClient,
	workspaceKey: readonly unknown[],
	baseUrl: string,
	userId: string,
	project?: { orgId: string; id: string },
) {
	const reads = getSharedArtifactReads(queryClient);
	const projectSessionIds = project
		? new Set(
			(queryClient.getQueryData<WorkspaceSummary[]>(workspaceKey) ?? [])
				.find((workspace) => workspace.cloudOrgId === project.orgId && workspace.id === project.id)
				?.sessions.map((session) => session.id) ?? [],
		)
		: undefined;
	const suffix = `\n${userId}`;
	for (const key of [...reads.pending]) {
		if (!key.endsWith(suffix) || reads.inFlight.has(key)) continue;
		const [keyBaseUrl, keyOrgId, sessionId] = key.split("\n");
		if (keyBaseUrl !== baseUrl || !keyOrgId || !sessionId) continue;
		if (project && (keyOrgId !== project.orgId || !projectSessionIds?.has(sessionId))) continue;
		reads.pending.delete(key);
		const files = reads.last.get(key);
		patchSharedArtifactSession(
			queryClient,
			workspaceKey,
			keyOrgId,
			sessionId,
			files ? { artifactFiles: files, artifactFilesPending: undefined, artifactFilesError: undefined } : { artifactFilesPending: undefined, artifactFilesError: true },
		);
	}
}

export function retryCloudArtifactFiles(queryClient: QueryClient, baseUrl: string, orgId: string, sessionId: string, shared = false, userId?: string) {
	if (shared) {
		const reads = getSharedArtifactReads(queryClient);
		if (userId) {
			const readKey = sharedArtifactReadKey(baseUrl, orgId, sessionId, userId);
			reads.failed.delete(readKey);
			reads.pending.add(readKey);
			const workspaceKey = [...sharedCloudWorkspacesQueryKey, baseUrl, userId];
			patchSharedArtifactSession(queryClient, workspaceKey, orgId, sessionId, { artifactFilesPending: true, artifactFilesError: undefined });
		} else {
			const prefix = `${baseUrl}\n${orgId}\n${sessionId}\n`;
			for (const key of reads.failed.keys()) {
				if (key.startsWith(prefix)) {
					reads.failed.delete(key);
					reads.pending.add(key);
				}
			}
		}
	}
	void queryClient.invalidateQueries({ queryKey: cloudArtifactSessionFilesQueryKey(baseUrl, orgId, sessionId) });
	return queryClient.invalidateQueries({ queryKey: shared ? sharedCloudWorkspacesQueryKey : cloudSessionsQueryKey });
}

/**
 * A shared session with its artifact files, read once per artifact version as
 * the organization's own sessions' files are. A session listed without
 * artifacts (or by a control plane that does not count them) comes back as it
 * is. One whose files cannot be read keeps the last files read for it, as an
 * organization's own session does, and is read again a minute later.
 */
async function withSharedArtifactFiles(
	queryClient: QueryClient,
	client: Pick<CloudCpClient, "listSessionArtifacts">,
	baseUrl: string,
	userId: string,
	session: CloudCpSession,
): Promise<CloudCpSession> {
	const reads = getSharedArtifactReads(queryClient);
	const key = sharedArtifactReadKey(baseUrl, session.orgId, session.id, userId);
	const workspaceKey = [...sharedCloudWorkspacesQueryKey, baseUrl, userId];
	if ((session.artifactCount ?? 0) === 0) {
		if (session.artifactCount === 0) {
			nextSharedArtifactGeneration(reads, key);
			reads.last.delete(key);
			reads.failed.delete(key);
			reads.pending.delete(key);
			reads.inFlight.delete(key);
			patchSharedArtifactSession(queryClient, workspaceKey, session.orgId, session.id, { artifactFiles: [], artifactFilesPending: undefined, artifactFilesError: undefined });
		}
		return session;
	}
	const version = cloudArtifactVersion(session);
	const withLastFiles = () => {
		const files = reads.last.get(key);
		return files ? { ...session, artifactFiles: files } : { ...session, artifactFilesError: true };
	};
	const failed = reads.failed.get(key);
	if (!reads.pending.has(key) && failed?.version === version && Date.now() - failed.at < SHARED_ARTIFACT_RETRY_MS) return withLastFiles();
	const generation = nextSharedArtifactGeneration(reads, key);
	reads.pending.add(key);
	reads.inFlight.add(key);
	if (!reads.last.has(key)) {
		patchSharedArtifactSession(queryClient, workspaceKey, session.orgId, session.id, { artifactFilesPending: true, artifactFilesError: undefined });
	}
	try {
		const artifactFiles = await queryClient.fetchQuery({
			queryKey: [...cloudArtifactFilesQueryKey(baseUrl, session.orgId, session.id, version), "shared", userId],
			staleTime: Infinity,
			retry: 1,
			queryFn: ({ signal }) =>
				withCloudArtifactListSlot(async () => (await client.listSessionArtifacts(session.orgId, session.id, { signal })).artifacts),
		});
		if (reads.generations.get(key) !== generation) return session;
		reads.inFlight.delete(key);
		reads.pending.delete(key);
		reads.failed.delete(key);
		reads.last.set(key, artifactFiles);
		patchSharedArtifactSession(queryClient, workspaceKey, session.orgId, session.id, { artifactFiles, artifactFilesPending: undefined, artifactFilesError: undefined });
		return { ...session, artifactFiles };
	} catch {
		if (reads.generations.get(key) !== generation) return session;
		reads.inFlight.delete(key);
		reads.pending.delete(key);
		reads.failed.set(key, { version, at: Date.now() });
		const files = reads.last.get(key);
		patchSharedArtifactSession(
			queryClient,
			workspaceKey,
			session.orgId,
			session.id,
			files ? { artifactFiles: files, artifactFilesPending: undefined, artifactFilesError: undefined } : { artifactFilesPending: undefined, artifactFilesError: true },
		);
		return withLastFiles();
	}
}

/**
 * Cloud projects and sessions people in other organizations shared with this
 * person, as workspaces beside their own. A project shared both whole and
 * one session at a time shows once. Each shared session carries its artifact
 * files, so a guest sees them as the owner does.
 */
export function useSharedCloudWorkspacesQuery(options: WorkspaceSubscriptionOptions = {}) {
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const queryKey = [...sharedCloudWorkspacesQueryKey, baseUrl, userId];
	return useQuery({
		queryKey,
		enabled: options.enabled !== false && ready && Boolean(userId),
		subscribed: options.subscribed,
		retry: SHARED_WORKSPACE_RETRIES,
		refetchInterval: 15_000,
		queryFn: async ({ signal }): Promise<WorkspaceSummary[]> => {
			const finalAttempt = (queryClient.getQueryState(queryKey)?.fetchFailureCount ?? 0) >= SHARED_WORKSPACE_RETRIES;
			const { shared } = await client.listSharedProjects().catch((error: unknown) => {
				// A control plane without a shared list has nothing to share; a 404 on one project's sessions says nothing of the others.
				if (error instanceof CloudCpError && error.status === 404) return { shared: [] };
				if (finalAttempt && !signal.aborted) restorePendingSharedArtifactErrors(queryClient, queryKey, baseUrl, userId);
				throw error;
			});
			if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
			const byProject = new Map<string, CloudCpSharedProject[]>();
			for (const item of shared) {
				const key = `${item.project.orgId}/${item.project.id}`;
				byProject.set(key, [...(byProject.get(key) ?? []), item]);
			}
			// The first list does not wait for artifact files: one slow read held back every shared project.
			const first = queryClient.getQueryData(queryKey) === undefined;
			const sharedReads = getSharedArtifactReads(queryClient);
			const reads: Promise<CloudCpSession>[] = [];
			const workspaces = await Promise.all([...byProject.values()].map(async (items) => {
				const item = items[0]!;
				const projectKey = `${baseUrl}\n${item.project.orgId}\n${item.project.id}\n${userId}`;
				const projectGeneration = (sharedReads.projectGenerations.get(projectKey) ?? 0) + 1;
				sharedReads.projectGenerations.set(projectKey, projectGeneration);
				const { sessions } = await client.listSharedProjectSessions(item.project.orgId, item.project.id).catch((error: unknown) => {
					if (finalAttempt && !signal.aborted && sharedReads.projectGenerations.get(projectKey) === projectGeneration) {
						restorePendingSharedArtifactErrors(queryClient, queryKey, baseUrl, userId, { orgId: item.project.orgId, id: item.project.id });
					}
					throw error;
				});
				const staleListing = signal.aborted || sharedReads.projectGenerations.get(projectKey) !== projectGeneration;
				const files = staleListing
					? []
					: sessions.map((session) => withSharedArtifactFiles(queryClient, client, baseUrl, userId, session));
				if (!staleListing && first) reads.push(...files.filter((_, index) => (sessions[index]?.artifactCount ?? 0) > 0));
				const withFiles = staleListing
					? sessions.map((session) => {
						const cached = sharedReads.last.get(sharedArtifactReadKey(baseUrl, session.orgId, session.id, userId));
						return cached ? { ...session, artifactFiles: cached } : session;
					})
					: first
						? sessions.map((session) => {
							if ((session.artifactCount ?? 0) === 0) return session;
							const cached = sharedReads.last.get(sharedArtifactReadKey(baseUrl, session.orgId, session.id, userId));
							return cached ? { ...session, artifactFiles: cached } : session;
						})
						: await Promise.all(files);
				const workspace = toCloudWorkspace(item.project, withFiles, item.project.orgId);
				const share = workspaceShareOf(items);
				return {
					...workspace,
					sessions: workspace.sessions.map((session) => {
						if (!session.cloud) return session;
						const via = sharedSessionVia(share, session.id);
						return { ...session, cloud: { ...session.cloud, shared: true, ...(via ? { sharedVia: via } : {}) } };
					}),
					shared: share,
				};
			}));
			rememberSharedSessions(baseUrl, userId, workspaces.flatMap((workspace) => workspace.sessions.map((session) => session.id)));
			if (reads.length > 0) void Promise.all(reads).then(() => queryClient.invalidateQueries({ queryKey, exact: true }));
			return workspaces;
		},
	});
}

export function useRemoteWorkspaces(options: WorkspaceSubscriptionOptions & {
	/** Saved hosts whose last lists show while they connect or are offline; only connected hosts are read. */
	cachedHostIds?: string[];
} = {}) {
	const connected = useConnectedHosts();
	const cachedHostIds = options.cachedHostIds;
	const hostIds = useMemo(
		() => cachedHostIds?.length ? [...new Set([...connected, ...cachedHostIds])] : connected,
		[cachedHostIds, connected],
	);
	const projects = useQueries({
		queries: hostIds.map((hostId) => ({
			queryKey: remoteProjectsQueryKey(hostId),
			queryFn: () => fetchRemoteProjects(hostId),
			// Off (a hidden surface), this reader neither fetches nor polls; others keep the cache fresh.
			enabled: options.enabled !== false && connected.includes(hostId),
			retry: 1,
			refetchInterval: 15_000,
		})),
		// useQueries reads subscribed here, beside queries, never per query.
		subscribed: options.subscribed,
	});
	const sessions = useQueries({
		queries: hostIds.map((hostId) => ({
			queryKey: remoteSessionsQueryKey(hostId),
			queryFn: () => fetchRemoteSessions(hostId),
			// Off (a hidden surface), this reader neither fetches nor polls; others keep the cache fresh.
			enabled: options.enabled !== false && connected.includes(hostId),
			retry: 1,
			refetchInterval: 15_000,
		})),
		// useQueries reads subscribed here, beside queries, never per query.
		subscribed: options.subscribed,
	});
	// Pins removed here that the host has not confirmed yet (it may be offline).
	const unpins = useRemoteUnpinStore((state) => state.unpins);
	const live = (predicate: (index: number) => boolean) => hostIds.filter((hostId, index) => connected.includes(hostId) && predicate(index));
	// Every render of the shell would otherwise hand out new lists, which
	// re-renders the sidebar and its rows even with no remote hosts. Rebuild
	// them only when something the mapping reads changed: a host's data, a
	// pending unpin, the language (the Scratchpad name), an in-flight kill or
	// project removal (a remote row hides at once).
	const language = useTranslation().i18n.language;
	const killVersion = useSyncExternalStore(subscribeOptimisticSessionKills, optimisticSessionKillsVersion);
	const removalVersion = useSyncExternalStore(subscribeOptimisticProjectRemovals, optimisticProjectRemovalsVersion);
	const renameVersion = useOptimisticRenamesVersion();
	const dataInputs = useStableArray([
		hostIds,
		unpins,
		language,
		killVersion,
		removalVersion,
		renameVersion,
		...projects.map((query) => query.data),
		...sessions.map((query) => query.data),
	]);
	const data = useMemo(
		() => hostIds.flatMap((hostId, index) => projects[index]?.data
			? applyOptimisticSessionTitles(toRemoteWorkspaces(hostId, projects[index].data, sessions[index]?.data ?? []))
				.map((workspace) => withRemoteUnpins(workspace, unpins))
			: []),
		// dataInputs holds every value read here, including the ones the mapping
		// reads outside React (the language, in-flight kills, removals and renames).
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[dataInputs],
	);
	const loadedProjectHostIds = useStableArray(live((index) => projects[index]?.data !== undefined));
	const loadedSessionHostIds = useStableArray(live((index) => sessions[index]?.data !== undefined));
	const failedHostIds = useStableArray(live((index) => Boolean(projects[index]?.isError || sessions[index]?.isError)));
	// Connected hosts whose first read is still on its way.
	const pendingHostIds = useStableArray(live((index) => Boolean(projects[index]?.isLoading || sessions[index]?.isLoading)));
	return {
		data,
		loadedProjectHostIds,
		loadedSessionHostIds,
		failedHostIds,
		pendingHostIds,
		refetch: () => Promise.all([...projects, ...sessions].map((query) => query.refetch())),
	};
}

/** A host-qualified project detail query for the board. It shares the remote
 * session query's key, so session mutations refresh both detail surfaces. */
export function useRemoteProjectQuery(hostId: string, projectId: string) {
	const unpins = useRemoteUnpinStore((state) => state.unpins);
	// A new select per rename change re-runs it, so a rename in flight shows at once.
	const renameVersion = useOptimisticRenamesVersion();
	const select = useCallback((workspaces: WorkspaceSummary[]) => {
		const workspace = applyOptimisticSessionTitles(workspaces).find((candidate) => candidate.id === projectId);
		return workspace && withRemoteUnpins(workspace, unpins);
		// renameVersion is read outside React by applyOptimisticSessionTitles.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [projectId, unpins, renameVersion]);
	return useQuery({
		queryKey: remoteWorkspaceQueryKey(hostId),
		queryFn: () => fetchRemoteWorkspaces(hostId),
		select,
		enabled: Boolean(hostId && projectId),
		retry: 1,
	});
}

/** Whether the project list already loaded for this host (the local daemon's,
 * or a remote host's) has this project. It reads the cache only and never
 * fetches, so it is false until something else has loaded that list. Cloud
 * projects are never in these lists. */
export function useCachedProjectListed(projectId?: string, hostId?: string): boolean {
	const select = useCallback(
		(projects: { id: string }[]) => projects.some((project) => project.id === projectId),
		[projectId],
	);
	// Same options as the queries that own these lists: TanStack copies the
	// options of whichever observer rendered last onto the shared query, so a
	// bare observer here would drop their retry rules for the next refetch.
	const listed = useQuery<{ id: string }[], Error, boolean>(hostId
		? { queryKey: remoteProjectsQueryKey(hostId), queryFn: () => fetchRemoteProjects(hostId), retry: 1, select, enabled: false }
		: { ...workspaceQueryOptions, select, enabled: false });
	return Boolean(projectId) && listed.data === true;
}

/** Every project on one remote host, from the same cache as the board's
 * project query. The archive modal reads it, only while it is open. */
export function useRemoteHostWorkspacesQuery(hostId: string, options: WorkspaceSubscriptionOptions = {}) {
	const queryClient = useQueryClient();
	useSeedRemoteWorkspaces(queryClient, hostId);
	return useQuery({
		queryKey: remoteWorkspaceQueryKey(hostId),
		queryFn: () => fetchRemoteWorkspaces(hostId),
		enabled: Boolean(hostId) && options.enabled !== false,
		subscribed: options.subscribed,
		retry: 1,
		initialData: () => cachedRemoteWorkspaces(queryClient, hostId),
		initialDataUpdatedAt: () => cachedRemoteReadAt(queryClient, hostId),
	});
}

export type SenderSource = { workspace: WorkspaceSummary; session: WorkspaceSession; owner?: WorkspaceSummary };

type RemoteSessions = Awaited<ReturnType<typeof fetchRemoteSessions>>;
type RemoteProjects = Awaited<ReturnType<typeof fetchRemoteProjects>>;

/** Reads a connected host's session and project lists when nothing has read them yet. */
export function prefetchRemoteHostLists(client: QueryClient, hostId: string): void {
	void client.prefetchQuery({ queryKey: remoteSessionsQueryKey(hostId), queryFn: () => fetchRemoteSessions(hostId), retry: 1, staleTime: Number.POSITIVE_INFINITY });
	void client.prefetchQuery({ queryKey: remoteProjectsQueryKey(hostId), queryFn: () => fetchRemoteProjects(hostId), retry: 1, staleTime: Number.POSITIVE_INFINITY });
}

/**
 * One session on a remote host, its project and, for a worker, the project of
 * the orchestrator that started it, from the lists the sidebar keeps for that
 * host. With `fetch` (the host is connected) it reads a list nothing has read
 * yet, and reads it once more when it was read before this mounted and lacks them.
 */
export function useRemoteHostSession(hostId: string, sessionId: string, { fetch = false }: { fetch?: boolean } = {}): SenderSource | undefined {
	const selectSession = useCallback((sessions: RemoteSessions) => {
		const session = sessions.find((entry) => entry.id === sessionId);
		if (!session) return undefined;
		const parent = session.parentSessionId ? sessions.find((entry) => entry.id === session.parentSessionId && entry.kind === "orchestrator") : undefined;
		return { session, ownerProjectId: parent?.projectId };
	}, [sessionId]);
	const sessions = useQuery({ queryKey: remoteSessionsQueryKey(hostId), queryFn: () => fetchRemoteSessions(hostId), retry: 1, enabled: fetch, staleTime: Number.POSITIVE_INFINITY, select: selectSession });
	const projectId = sessions.data?.session.projectId;
	const ownerProjectId = sessions.data?.ownerProjectId;
	const selectProject = useCallback((projects: RemoteProjects) => ({
		project: projects.find((project) => project.id === projectId),
		owner: ownerProjectId && ownerProjectId !== projectId ? projects.find((project) => project.id === ownerProjectId) : undefined,
	}), [ownerProjectId, projectId]);
	const projects = useQuery({ queryKey: remoteProjectsQueryKey(hostId), queryFn: () => fetchRemoteProjects(hostId), retry: 1, enabled: fetch, staleTime: Number.POSITIVE_INFINITY, select: selectProject });
	const [mountedAt] = useState(Date.now);
	const missing = fetch && sessions.isSuccess && projects.isSuccess
		&& ((!sessions.data && sessions.dataUpdatedAt < mountedAt) || (Boolean(projectId) && !projects.data?.project && projects.dataUpdatedAt < mountedAt));
	const reread = useRef(false);
	const { refetch: refetchSessions } = sessions;
	const { refetch: refetchProjects } = projects;
	useEffect(() => {
		if (!missing || reread.current) return;
		reread.current = true;
		void refetchSessions({ cancelRefetch: false });
		void refetchProjects({ cancelRefetch: false });
	}, [missing, refetchProjects, refetchSessions]);
	const session = sessions.data?.session;
	const listed = projects.data;
	return useMemo(() => {
		if (!session || !listed) return undefined;
		const workspace = toRemoteWorkspaces(hostId, listed.project ? [listed.project] : [], [session])[0];
		const shown = workspace?.sessions[0];
		const owner = listed.owner ? toRemoteWorkspaces(hostId, [listed.owner], [])[0] : undefined;
		return workspace && shown ? { workspace, session: shown, ...(owner ? { owner } : {}) } : undefined;
	}, [hostId, listed, session]);
}

/** One session on this computer, its project and, for a worker, its orchestrator's project, from the list the shell keeps. */
export function useLocalSession(sessionId: string): SenderSource | undefined {
	const select = useCallback((workspaces: WorkspaceSummary[]) => {
		for (const workspace of workspaces) {
			const session = workspace.sessions.find((entry) => entry.id === sessionId);
			if (!session) continue;
			const owner = session.parentSessionId
				? workspaces.find((candidate) => candidate.sessions.some((parent) => parent.id === session.parentSessionId && parent.kind === "orchestrator"))
				: undefined;
			return { workspace, session, ...(owner && owner !== workspace ? { owner } : {}) };
		}
		return undefined;
	}, [sessionId]);
	return useQuery({ ...workspaceQueryOptions, select, enabled: false }).data;
}

// Route-level recovery for a Cloud session that has just been created or whose
// list cache is stale. The session screen must resolve it through the control
// plane, never try the local daemon just because the list query has not caught
// up yet.
export function useCloudSessionQuery(
	orgId: string | undefined,
	sessionId: string,
	enabled = true,
	// Poll like the sessions list does while the caller shows this lookup
	// rather than the list's row (a session opened before the list has it):
	// otherwise its lifecycle stays where it was when the view opened.
	poll = false,
	linked = false,
) {
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: linked });
	const queryClient = useQueryClient();
	const projects = useCloudProjectsQuery({ enabled });
	const lookup = useQuery({
		// Creates and mention prefetches can seed the ordinary key. Linked
		// sessions require a read under the account that followed the link.
		queryKey: ["cloud-session", baseUrl, orgId ?? "", sessionId, ...(linked ? [userId] : [])],
		enabled: enabled && ready && orgId !== undefined && sessionId !== "",
		// A session the control plane does not have (deleted) is not asked for
		// again.
		retry: (failures, error) => failures < 1 && !isCloudNotFound(error),
		// The poll stops once the lookup fails (a deleted session, or the
		// control plane unreachable: a window focus refetch resumes it once it
		// answers again) or the session is terminated, whose lifecycle no longer
		// moves on its own.
		refetchInterval: (query) =>
			poll && query.state.status !== "error" && !query.state.data?.isTerminated ? 5000 : false,
		queryFn: async (): Promise<CloudCpSession | undefined> => {
			if (orgId === undefined) return undefined;
			const readStartedAt = renameReadStarted();
			const response = await client.getSession(orgId, sessionId);
			return withOptimisticCloudSessionTitle(response.session, readStartedAt);
		},
	});
	// A session of a project made elsewhere (opened from a link, or right after
	// the API made it) brings that project into the list. Checked once both are
	// in, whichever arrives last.
	const lookedUp = lookup.data;
	const projectsLoaded = projects.data !== undefined;
	useEffect(() => {
		if (orgId === undefined || !lookedUp || !projectsLoaded) return;
		refetchCloudProjectsForUnknownSessions(queryClient, baseUrl, orgId, [lookedUp]);
	}, [baseUrl, lookedUp, orgId, projectsLoaded, queryClient]);
	return lookup;
}

function isCloudNotFound(error: unknown): boolean {
	return error instanceof CloudCpError && error.status === 404;
}

/** Whether the Cloud projects, the person's own or shared with them, are still being read for the first time. */
export function useCloudWorkspacesLoading(enabled = true): boolean {
	const { loading } = useCloudCp(enabled);
	const org = useCloudOrg(enabled);
	const own = useCloudProjectsQuery({ enabled });
	const shared = useSharedCloudWorkspacesQuery({ enabled });
	return enabled && (loading || org.isLoading || own.isLoading || shared.isLoading);
}

export type CloudSources = { own: SourceState; shared: SourceState };

export function useWorkspaceQuery(options: WorkspaceSubscriptionOptions = {}) {
	const local = useQuery({ ...workspaceQueryOptions, subscribed: options.subscribed, enabled: options.enabled });
	const includeCloud = options.includeCloud !== false;
	const cloudOptions = { ...options, enabled: includeCloud && options.enabled !== false };
	const cloud = useCloudProjectsQuery(cloudOptions);
	const cloudSessions = useCloudSessionsQuery(cloudOptions);
	const sharedWorkspaces = useSharedCloudWorkspacesQuery(cloudOptions);
	const { org, ready, error: orgError } = useCloudOrg();
	const orgId = org?.id;
	const localData = local.data;
	const cloudData = cloud.data;
	const cloudSessionData = cloudSessions.data;
	const sharedData = sharedWorkspaces.data;
	const queryClient = useQueryClient();
	const { baseUrl: cloudBaseUrl, loading: cloudGateLoading } = useCloudCp();
	// The merged list drops pending removals too (a shared project is not in the
	// own-project list); the version rebuilds it when one starts or ends.
	const removalVersion = useSyncExternalStore(subscribeOptimisticProjectRemovals, optimisticProjectRemovalsVersion);
	// A confirmed rename redraws every list in the commit that closes its editor;
	// the cached lists catch up a tick later (TanStack notifies on a timeout).
	const renameVersion = useOptimisticRenamesVersion();
	// Checked where both lists meet, so it runs whichever arrives last: the
	// session list can resolve before the project list on the first load.
	useEffect(() => {
		if (!includeCloud || !ready || orgId === undefined || cloudData === undefined || !cloudSessionData) return;
		refetchCloudProjectsForUnknownSessions(queryClient, cloudBaseUrl, orgId, cloudSessionData);
	}, [cloudBaseUrl, cloudData, cloudSessionData, includeCloud, orgId, queryClient, ready]);
	const cloudWorkspaceCache = useRef(new Map<string, { project: CloudCpProject; sessions: CloudCpSession[]; orgId: string; summary: WorkspaceSummary }>());
	const merged = useMemo(() => {
		if (!includeCloud) return localData;
		// Local stays authoritative for loading/error semantics: cloud items only
		// render once the local list exists, and never replace it.
		if (localData === undefined) return localData;
		// Signing out (or turning the offering off) disables the cloud queries,
		// but react-query keeps their last data; without this gate the stale
		// cloud projects would keep rendering for a signed-out user.
		if (!ready || orgId === undefined) return localData;
		const sessions = cloudSessionData ?? [];
		const sessionsByProject = new Map<string, CloudCpSession[]>();
		for (const session of sessions) {
			let list = sessionsByProject.get(session.projectId);
			if (!list) {
				list = [];
				sessionsByProject.set(session.projectId, list);
			}
			list.push(session);
		}
		const prevCache = cloudWorkspaceCache.current;
		const nextCache = new Map<string, { project: CloudCpProject; sessions: CloudCpSession[]; orgId: string; summary: WorkspaceSummary }>();
		const own = (cloudData ?? []).map((project) => {
			const projSessions = sessionsByProject.get(project.id) ?? [];
			const cached = prevCache.get(project.id);
			if (
				cached &&
				cached.project === project &&
				cached.orgId === orgId &&
				cached.sessions.length === projSessions.length &&
				cached.sessions.every((s, idx) => s === projSessions[idx])
			) {
				nextCache.set(project.id, cached);
				return cached.summary;
			}
			const summary = toCloudWorkspace(project, projSessions, orgId);
			nextCache.set(project.id, { project, sessions: projSessions, orgId, summary });
			return summary;
		});
		cloudWorkspaceCache.current = nextCache;
		// A project shared from the person's own organization is already listed.
		const shared = (sharedData ?? []).filter((workspace) => !own.some((ownWorkspace) => ownWorkspace.id === workspace.id));
		if (own.length === 0 && shared.length === 0) return localData;
		return applyOptimisticProjectRemovals(placeStandaloneWorkspaceLast([...localData, ...own, ...shared]));
		// removalVersion is read outside React by applyOptimisticProjectRemovals.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [localData, cloudData, cloudSessionData, sharedData, includeCloud, orgId, ready, removalVersion]);
	// renameVersion is read outside React by applyOptimisticSessionTitles.
	// eslint-disable-next-line react-hooks/exhaustive-deps
	const data = useMemo(() => applyOptimisticSessionTitles(merged), [merged, renameVersion]);
	// Local keeps the query's own error; a failed cloud list only counts while its items would merge in.
	const cloudError = includeCloud && ready && orgId !== undefined ? (cloud.error ?? cloudSessions.error ?? sharedWorkspaces.error ?? null) : null;
	const sharedError = sharedWorkspaces.error;
	const ownError = orgId === undefined ? orgError : (cloud.error ?? cloudSessions.error);
	const sourceState = (answered: boolean, error: unknown): SourceState => {
		if (!includeCloud || (!ready && !cloudGateLoading)) return "ready";
		if (answered && orgId !== undefined) return "ready";
		return error ? "failed" : "pending";
	};
	const own = sourceState(cloudData !== undefined && cloudSessionData !== undefined, ownError);
	const shared = sourceState(sharedData !== undefined, orgId === undefined ? orgError : sharedError);
	const cloudSources: CloudSources = { own, shared };
	return withQueryFields(local, { data, cloudError, cloudSources });
}

/**
 * One local session read by its id, for a session the workspace list does not
 * hold (yet). Its project's name comes from the list when that is read.
 */
export function directSessionQueryOptions(queryClient: QueryClient, sessionId: string) {
	return {
		queryKey: ["session", sessionId] as const,
		retry: (attempt: number, error: Error) => apiErrorCode(error) === "SESSION_NOT_FOUND" && attempt < 4,
		retryDelay: 250,
		queryFn: async () => {
			const readStartedAt = renameReadStarted();
			const { data, error } = await apiClient.GET("/api/v1/sessions/{sessionId}", {
				params: { path: { sessionId } },
			});
			if (error) throw error;
			const session = data?.session;
			if (!session) return undefined;
			const project = session.projectId
				? (queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)?.find((workspace) => workspace.id === session.projectId) ??
					({ id: session.projectId, name: "" } satisfies Pick<WorkspaceSummary, "id" | "name">))
				: ({
						id: STANDALONE_WORKSPACE_ID,
						name: standaloneWorkspaceName(),
					} satisfies Pick<WorkspaceSummary, "id" | "name">);
			return withOptimisticSessionTitle(toWorkspaceSession(session, project), readStartedAt);
		},
	};
}

/**
 * Subscribe a detail surface to one session instead of the complete workspace
 * tree. TanStack Query applies structural sharing to the selected value, so an
 * activity update elsewhere no longer redraws the open session workspace.
 */
export function useWorkspaceSession(sessionId: string, hostId?: string, localLookupEnabled = true) {
	const queryClient = useQueryClient();
	useSeedRemoteWorkspaces(queryClient, hostId);
	const selectRemoteSession = useMemo(
		() => (workspaces: WorkspaceSummary[]) => workspaces.flatMap((workspace) => workspace.sessions).find((session) => session.id === sessionId),
		[sessionId],
	);
	const remote = useQuery({
		queryKey: remoteWorkspaceQueryKey(hostId ?? ""),
		queryFn: () => fetchRemoteWorkspaces(hostId ?? ""),
		select: selectRemoteSession,
		enabled: Boolean(hostId && sessionId),
		// The sidebar's lists (read, or kept from the last visit) show the session at
		// once, also while the host is offline; the read then replaces them.
		initialData: () => hostId ? cachedRemoteWorkspaces(queryClient, hostId) : undefined,
		initialDataUpdatedAt: () => hostId ? cachedRemoteReadAt(queryClient, hostId) : undefined,
	});
	const selectLocalSession = useMemo(
		() => (workspaces: WorkspaceSummary[]) =>
			workspaces.flatMap((workspace) => workspace.sessions).find((session) => session.id === sessionId),
		[sessionId],
	);
	const local = useQuery({ ...workspaceQueryOptions, select: selectLocalSession, enabled: localLookupEnabled && !hostId });
	const localWorkspaces = useQuery({ ...workspaceQueryOptions, subscribed: false, enabled: localLookupEnabled && Boolean(sessionId) && !hostId });
	const direct = useQuery({
		...directSessionQueryOptions(queryClient, sessionId),
		enabled: localLookupEnabled && Boolean(sessionId) && !hostId && local.data === undefined,
	});
	// Only subscribe to cloud queries when this session is not already resolved locally,
	// so 5s cloud session polls never re-render an open local SessionView.
	const needsCloudLookup = !hostId && local.data === undefined && direct.data === undefined;
	const cloud = useCloudProjectsQuery({ enabled: needsCloudLookup, subscribed: needsCloudLookup });
	const cloudSessions = useCloudSessionsQuery({ enabled: needsCloudLookup, subscribed: needsCloudLookup });
	const { org, ready } = useCloudOrg();
	const resolvedDirectSession = useMemo(() => {
		if (!direct.data) return undefined;
		const workspace = localWorkspaces.data?.find((candidate) => candidate.id === direct.data?.workspaceId);
		if (!workspace || direct.data.workspaceName === workspace.name) return direct.data;
		return { ...direct.data, workspaceName: workspace.name };
	}, [direct.data, localWorkspaces.data]);
	const cloudSession = useMemo(() => {
		if (!ready || !org?.id || !cloud.data || !cloudSessions.data) return undefined;
		const session = cloudSessions.data.find((candidate) => candidate.id === sessionId);
		if (!session) return undefined;
		const project = cloud.data.find((candidate) => candidate.id === session.projectId);
		return project ? toCloudWorkspaceSession(session, project, org.id) : undefined;
	}, [cloud.data, cloudSessions.data, org?.id, ready, sessionId]);
	useEffect(() => {
		if (hostId || !localLookupEnabled) return;
		if (!resolvedDirectSession) return;
		queryClient.setQueryData<WorkspaceSummary[]>(workspaceQueryKey, (current) => {
			if (!current) return current;
			let changed = false;
			const next = current.map((workspace) => {
				if (workspace.id !== resolvedDirectSession.workspaceId) return workspace;
				if (workspace.sessions.some((session) => session.id === resolvedDirectSession.id)) return workspace;
				changed = true;
				return {
					...workspace,
					sessions: [...workspace.sessions, resolvedDirectSession],
				};
			});
			return changed ? next : current;
		});
	}, [queryClient, resolvedDirectSession, hostId, localLookupEnabled]);
	// A rename in flight shows from the commit that closes its editor.
	const renameVersion = useOptimisticRenamesVersion();
	const found = hostId ? remote.data : (local.data ?? resolvedDirectSession ?? cloudSession);
	// renameVersion is read outside React by withOptimisticSessionTitle.
	// eslint-disable-next-line react-hooks/exhaustive-deps
	const data = useMemo(() => withOptimisticSessionTitle(found), [found, renameVersion]);
	if (hostId) return withQueryFields(remote, { data });
	return withQueryFields(local, {
		data,
		isLoading: local.isLoading || direct.isLoading,
	});
}

export function useRemoteSessionProject(sessionId: string, hostId?: string) {
	const selectProject = useMemo(
		() => (workspaces: WorkspaceSummary[]) => {
			const project = workspaces.find((workspace) => workspace.sessions.some((session) => session.id === sessionId));
			return project && { kind: project.kind, workerLabels: isWorkerTarget(project.sessions.find((session) => session.id === sessionId), workspaces) };
		},
		[sessionId],
	);
	return useQuery({
		queryKey: remoteWorkspaceQueryKey(hostId ?? ""),
		queryFn: () => fetchRemoteWorkspaces(hostId ?? ""),
		select: selectProject,
		enabled: Boolean(hostId && sessionId),
	}).data;
}

export type ParentOrchestrator = {
	project: Pick<WorkspaceSummary, "id" | "hostId" | "cloudOrchestratorMode"> & { identity: NonNullable<WorkspaceSummary["identity"]> };
	orchestrator?: WorkspaceSession;
};

function selectParentOrchestrator(workspaces: WorkspaceSummary[], session: WorkspaceSession | undefined): ParentOrchestrator | undefined {
	const project = parentOrchestratorProject(session, workspaces);
	if (!project?.identity) return undefined;
	return {
		project: { id: project.id, hostId: project.hostId, cloudOrchestratorMode: project.cloudOrchestratorMode, identity: project.identity },
		orchestrator: newestActiveOrchestrator(project.sessions),
	};
}

export type WorkspaceScope = {
	project?: Pick<WorkspaceSummary, "id" | "kind" | "name" | "orchestratorAgent" | "standaloneAgent" | "identity" | "shared" | "cloudOrchestratorMode">;
	hasWorkerSessions: boolean;
	session?: WorkspaceSession;
	orchestrator?: WorkspaceSession;
	/** The orchestrator that started the routed session, whichever project it is in. */
	parent?: ParentOrchestrator;
	/** The V2 project shared with this person that the routed worker is in. */
	guestProject?: WorkspaceScope["project"];
	/** The terminal orchestrator the routed Chat one took over from. */
	terminalOrchestratorId?: string;
	/** The Chat orchestrator that took over from the routed terminal one. */
	chatOrchestratorId?: string;
};

function selectWorkspaceScope(
	workspaces: WorkspaceSummary[],
	projectId: string | undefined,
	sessionId: string | undefined,
	viewed?: WorkspaceSession,
): WorkspaceScope {
	const session = sessionId
		? workspaces.flatMap((workspace) => workspace.sessions).find((candidate) => candidate.id === sessionId && (!viewed || Boolean(candidate.cloud) === Boolean(viewed.cloud)))
		: undefined;
	const resolvedProjectId = session?.workspaceId ?? projectId;
	const workspace = resolvedProjectId ? workspaces.find((candidate) => candidate.id === resolvedProjectId) : undefined;
	// Do not carry the project's complete sessions array into shell chrome. With
	// React Query's structural sharing, this small metadata projection retains
	// its identity when another session in the same project streams an update.
	const project = workspace
		? {
				id: workspace.id,
				kind: workspace.kind,
				name: workspace.name,
				orchestratorAgent: workspace.orchestratorAgent,
				...(workspace.standaloneAgent ? { standaloneAgent: true } : {}),
				...(workspace.identity ? { identity: workspace.identity } : {}),
				...(workspace.shared ? { shared: workspace.shared } : {}),
				...(workspace.cloudOrchestratorMode ? { cloudOrchestratorMode: workspace.cloudOrchestratorMode } : {}),
			}
		: undefined;
	return {
		project,
		session,
		hasWorkerSessions: workspace ? workerSessions(workspace.sessions).length > 0 : false,
		orchestrator: workspace ? newestActiveOrchestrator(workspace.sessions) : undefined,
		parent: selectParentOrchestrator(workspaces, session ?? viewed),
		terminalOrchestratorId: workspace && session ? earlierTerminalOrchestrator(workspace.sessions, session)?.id : undefined,
		chatOrchestratorId: workspace && session ? newerChatOrchestrator(workspace.sessions, session)?.id : undefined,
	};
}

/**
 * Subscribe shell chrome to just the routed project and session. This avoids
 * redrawing the topbar for streamed activity from every other project.
 * `viewed` is the routed session as its view shows it: Cloud lists only its newest, and a local one can have the same ID.
 */
export function useWorkspaceScope(projectId?: string, sessionId?: string, hostId?: string, viewed?: WorkspaceSession) {
	const selectLocalScope = useMemo(
		() => (workspaces: WorkspaceSummary[]) => selectWorkspaceScope(workspaces, projectId, sessionId, viewed),
		[projectId, sessionId, viewed],
	);
	const local = useQuery({ ...workspaceQueryOptions, select: selectLocalScope, enabled: !hostId });
	const remote = useQuery({ queryKey: remoteWorkspaceQueryKey(hostId ?? ""), queryFn: () => fetchRemoteWorkspaces(hostId ?? ""), select: selectLocalScope, enabled: Boolean(hostId) });
	// Only subscribe to cloud queries when this scope is not already resolved locally.
	const foundLocally = !viewed?.cloud && Boolean(local.data?.project || local.data?.session);
	const needsCloudLookup = !hostId && !foundLocally;
	const cloud = useCloudProjectsQuery({ enabled: needsCloudLookup, subscribed: needsCloudLookup });
	const cloudSessions = useCloudSessionsQuery({ enabled: needsCloudLookup, subscribed: needsCloudLookup });
	const shared = useSharedCloudWorkspacesQuery({ enabled: needsCloudLookup && Boolean(sessionId), subscribed: needsCloudLookup });
	const { org, ready } = useCloudOrg();
	const cloudScope = useMemo(() => {
		if (!ready || !org?.id || !cloud.data) return undefined;
		const workspaces = cloud.data.map((project) => toCloudWorkspace(project, cloudSessions.data ?? [], org.id));
		return selectWorkspaceScope(workspaces, projectId, sessionId, viewed);
	}, [cloud.data, cloudSessions.data, org?.id, projectId, ready, sessionId, viewed]);
	const sharedScope = useMemo(() => {
		if (!ready || !sessionId || !shared.data) return undefined;
		const { parent, project, session } = selectWorkspaceScope(shared.data, undefined, sessionId);
		const guestProject = project && session && !isOrchestratorSession(session) && isGuestOrchestrator(project) ? project : undefined;
		return { parent, guestProject };
	}, [ready, sessionId, shared.data]);
	// Match useWorkspaceQuery's local-first semantics: do not reveal cloud
	// records before the local workspace query has resolved successfully.
	const own = foundLocally || !local.isSuccess
		? local.data
		: cloudScope ?? local.data;
	const data = useMemo(() => own && !own.session && sharedScope ? { ...own, parent: sharedScope.parent ?? own.parent, guestProject: sharedScope.guestProject } : own, [own, sharedScope]);
	return hostId ? remote : withQueryFields(local, { data });
}

function selectTraySessions(workspaces: WorkspaceSummary[]): TraySessionEntry[] {
	const entries: TraySessionEntry[] = [];
	for (const workspace of workspaces) {
		for (const session of workerSessions(workspace.sessions)) {
			const zone = attentionZone(session);
			if ((zone === "merge" && session.status === "merged") || (zone !== "action" && zone !== "merge")) continue;
			entries.push({
				projectId: session.workspaceId,
				projectName: workspace.name,
				sessionId: session.id,
				title: session.title,
				zone,
			});
		}
	}
	return entries;
}

export type BrowserTurnEntry = { sessionId: string; turn: boolean; composer: boolean; waiting: boolean; userMessageAt?: string };

function selectBrowserTurns(workspaces: WorkspaceSummary[]): BrowserTurnEntry[] {
	return workspaces.flatMap((workspace) =>
		workspace.sessions.map((session) => {
			const state = session.activity?.state;
			return {
				sessionId: session.id,
				turn: state === "active" || state === "waiting_input" || state === "blocked",
				composer: session.mode === "chat" && session.isTerminated !== true && !session.cloud,
				waiting: state === "waiting_input" || state === "blocked",
				userMessageAt: session.lastUserMessageAt,
			};
		}),
	);
}

/** Each local session's agent turn, and whether a composer can give its browser back. */
export function useBrowserTurnSessions() {
	return useQuery({ ...workspaceQueryOptions, select: selectBrowserTurns });
}

/**
 * The tray lives for the whole app lifetime, but only attention-worthy worker
 * sessions affect its native payload. Select that compact projection at the
 * query boundary so ordinary streamed activity does not wake the runtime.
 */
export function useWorkspaceTraySessions() {
	const local = useQuery({
		...workspaceQueryOptions,
		select: selectTraySessions,
	});
	const cloud = useCloudProjectsQuery();
	const cloudSessions = useCloudSessionsQuery();
	const { org, ready } = useCloudOrg();
	const cloudEntries = useMemo(() => {
		if (!ready || !org?.id || !cloud.data) return [];
		return selectTraySessions(cloud.data.map((project) => toCloudWorkspace(project, cloudSessions.data ?? [], org.id)));
	}, [cloud.data, cloudSessions.data, org?.id, ready]);
	const data = useMemo(() => {
		if (local.data === undefined) return undefined;
		return cloudEntries.length === 0 ? local.data : [...local.data, ...cloudEntries];
	}, [cloudEntries, local.data]);
	return withQueryFields(local, { data });
}

// Typed client for the cloud control plane's renderer-facing v0 surface
// (`/api/cloud/v1/*`). The transport is injected — `getToken` supplies the
// WorkOS bearer token and `fetchImpl` can be `window.fetch` today or an
// Electron-main-proxied fetch later — so this module never imports Electron
// APIs. Every call attaches `Authorization: Bearer <token>`; a 401 (or a
// missing token) surfaces as `CloudCpAuthError`, any other non-2xx as
// `CloudCpError` carrying the status and the control plane's envelope fields.
// No retries in v0: callers own retry policy.

import { CloudCpAuthError, CloudCpError, statusOnlyCloudCpMessage } from "./errors";
import { CLOUD_AGENT_PROVIDERS } from "../cloud-agents";
import { createSseFrameParser } from "./sse";
import type { CloudCpCreditLedger,
	CloudCpSideChat,
	CloudCpSubagent,
	CloudCpSideChatEventPage,
	CloudCpSideChatEvent,
	CloudCpSideChatMessageRequest,
	CloudCpSideChatTurn,
	CloudCpArtifactShareView,
	CloudCpArtifactComment,
	CloudCpArtifactCommentEditRequest,
	CloudCpArtifactCommentsResult,
	CloudCpArtifactCommentThread,
	CloudCpArtifactCommentThreadStatus,
	CloudCpArtifactReplyRequest,
	CloudCpArtifactThreadCreateRequest,
	CloudCpSharedArtifact,
	CloudCpOffering,
	CloudCpAgentProvider,
	CloudCpAddAgentAccountRequest,
	CloudCpUpdateAgentAccountRequest,
	CloudCpAgentAccountResponse,
	CloudCpAgentAccountsResponse,
	CloudCpAgentAccountTokenUsageResponse,
	CloudCpTokenUsageHoursResponse,
	CloudCpAgentAccountLimitsResponse,
	CloudCpSessionAgentAccount,
	CloudCpSwitchSessionAgentAccountRequest,
	CloudCpCancelTurnResponse,
	CloudCpChatEventsQuery,
	CloudCpChatEventsResponse,
	CloudCpPromptSuggestionRequest,
	CloudCpPromptSuggestionResponse,
	CloudCpChatModelsResponse,
	CloudCpChatSkillsResponse,
	CloudCpPersonalSkillLibrary,
	CloudCpCoderTemplateParametersResponse,
	CloudCpCoderTemplatesResponse,
	CloudCpComputeConnection,
	CloudCpComputeProvider,
	CloudCpCreateComputeConnectionRequest,
	CloudCpUpdateComputeConnectionRequest,
	CloudCpClientEvent,
	CloudCpCreateOrganizationRequest,
	CloudCpCreateOrganizationResponse,
	CloudCpCreateGitHubProjectRequest,
	CloudCpCreateGitHubRepositoryRequest,
	CloudCpCreateGitHubRepositoryResponse,
	CloudCpCreateStandaloneProjectRequest,
	CloudCpCreateOrchestratorRequest,
	CloudCpSetOrchestratorIdentityRequest,
	CloudCpProjectRepository,
	CloudCpProjectRoutineList,
	CloudCpNeedsYouList,
	CloudCpProjectFollowUpList,
	CloudCpProjectRepositoryChange,
	CloudCpRepositoryRequest,
	CloudCpEnsureChatRequest,
	CloudCpEnsureChatResult,
	CloudCpCreateStandaloneAgentRequest,
	CloudCpProjectListQuery,
	CloudCpStandaloneAgentResponse,
	CloudCpCreateProjectRequest,
	CloudCpCreateSessionRequest,
	CloudCpErrorEnvelope,
	CloudCpInvitationsResponse,
	CloudCpListQuery,
	CloudCpListSessionsQuery,
	CloudCpMeResponse,
	CloudCpNotificationEventsResponse,
	CloudCpNotificationListQuery,
	CloudCpNotificationListResponse,
	CloudCpOrgCoderConfigResponse,
	CloudCpDataRetention,
	CloudCpDataRetentionChange,
	CloudCpPutDataRetentionRequest,
	CloudCpPutDefaultInterfaceRequest,
	CloudCpOrgMembersResponse,
	CloudCpBillingInterval,
	CloudCpBillingLinkResponse,
	CloudCpBillingSummary,
	CloudCpDailyBillingUsage,
	CloudCpPublicFreeCloud,
	CloudCpPublicPlans,
	CloudCpPutOrgCoderConfigRequest,
	CloudCpProjectDeletedResponse,
	CloudCpProjectListResponse,
	CloudCpProjectResponse,
	CloudCpSessionPullRequestsResponse,
	CloudCpSessionReviewState,
	CloudCpTriggerReviewsRequest,
	CloudCpProjectSettingsRequest,
	CloudCpProjectEnvironment,
	CloudCpCommandRun,
	CloudCpCommandRunList,
	CloudCpRunCommandRequest,
	CloudCpSecret,
	CloudCpSecretList,
	CloudCpSecretScope,
	CloudCpCreateSecretRequest,
	CloudCpUpdateSecretRequest,
	CloudCpProjectIntakeStatus,
	CloudCpBrowserSignins,
	CloudCpAutomation,
	CloudCpAutomationList,
	CloudCpAutomationRun,
	CloudCpAutomationRunList,
	CloudCpCreateAutomationRequest,
	CloudCpUpdateAutomationRequest,
	CloudCpCreateGoalRequest,
	CloudCpGoalAction,
	CloudCpGoalEnvelope,
	CloudCpGoalList,
	CloudCpGoalStepInput,
	CloudCpUpdateGoalRequest,
	CloudCpUpdateGoalStepRequest,
	CloudCpServiceKeyList,
	CloudCpSetServiceKeyComputersInput,
	CloudCpCreateServiceKeyRequest,
	CloudCpCreatedServiceKey,
	CloudCpCreateCustomModelConnectionRequest,
	CloudCpCustomModelConnectionList,
	CloudCpCustomModelConnectionResponse,
	CloudCpUpdateCustomModelConnectionRequest,
	CloudCpVerifyCustomModelRequest,
	CloudCpVerifyCustomModelResponse,
	CloudCpProviderConnectionResponse,
	CloudCpProviderConnectionsResponse,
	CloudCpGitHubReposResponse,
	CloudCpStartGitHubInstallationResponse,
	CloudCpGitHubInstallationsResponse,
	CloudCpSyncGitHubInstallationResponse,
	CloudCpGitHubUserConnection,
	CloudCpGitHubRepositoriesPage,
	CloudCpPutAgentConnectionRequest,
	CloudCpSendMessageRequest,
	CloudCpSteerTurnRequest,
	CloudCpMentionCandidates,
	CloudCpMentionCandidatesQuery,
	CloudCpAside,
	CloudCpAsideListResponse,
	CloudCpAsideCreateRequest,
	CloudCpAsideReply,
	CloudCpAsideReplyRequest,
	CloudCpAsideSentMessage,
	CloudCpMentionToken,
	CloudCpAsideThread,
	CloudCpAsideThreadQuery,
	CloudCpCommentThreadPage,
	CloudCpCommentThreadQuery,
	CloudCpMyNotificationStateChange,
	CloudCpNotificationPreferences,
	CloudCpSendMessageResponse,
	CloudCpSteerTurnResponse,
	CloudCpEditQueuedMessageRequest,
	CloudCpEditQueuedMessageResponse,
	CloudCpChatBranches,
	CloudCpRerunEditedMessageResponse,
	CloudCpArtifactSelection,
	CloudCpComposerAnswer,
	CloudCpSessionDraft,
	CloudCpWriteRequest,
	CloudCpSessionChatSettings,
	CloudCpSharedSessionParticipants,
	CloudCpMergeRequest,
	CloudCpPullRequestDetails,
	CloudCpCreateShareLinkRequest,
	CloudCpShareLink,
	CloudCpSharedProject,
	CloudCpCreateShareGrantsRequest,
	CloudCpShareAccess,
	CloudCpShareCandidate,
	CloudCpShareEntry,
	CloudCpShareRole,
	CloudCpTeam,
	CloudCpTeamDetail,
	CloudCpTeamImpact,
	CloudCpTeamMemberAccess,
	CloudCpTeamMemberInput,
	CloudCpSession,
	CloudCpSessionFolder,
	CloudCpSessionChildrenResponse,
	CloudCpHarnessInspectResponse,
	CloudCpHarnessStatus,
	CloudCpHarnessVersion,
	CloudCpHarnessVersionsResponse,
	CloudCpSessionDeletedResponse,
	CloudCpSessionListResponse,
	CloudCpResumeSessionResponse,
	CloudCpRestoreSessionResponse,
	CloudCpForkSessionResponse,
	CloudCpSessionForkOptions,
	CloudCpRetrySessionStartupResponse,
	CloudCpSessionResponse,
	CloudCpSessionMoveCancelled,
	CloudCpSessionStartResponse,
	CloudCpSessionPinResponse,
	CloudCpSessionAgentUsageLimitResponse,
	CloudCpArtifactAccessResponse,
	CloudCpRenderAccessResponse,
	CloudCpArtifactVersion,
	CloudCpArtifactVersionSummary,
	CloudCpChatSearchResponse,
	CloudCpSaveArtifactRequest,
	CloudCpSessionArtifact,
	CloudCpAcknowledgeInterfaceTransitionNoticeResponse,
	CloudCpCancelInterfaceTransitionResponse,
	CloudCpInterfaceTransitionStatusResponse,
	CloudCpSavedTerminal,
	CloudCpStartInterfaceTransitionRequest,
	CloudCpStartInterfaceTransitionResponse,
	CloudCpWorkspaceDiff,
	CloudCpWorkspaceDiffFileDetail,
	CloudCpWorkspaceReviewRevisionQuery,
	CloudCpWorkspaceReviewRevisionResponse,
	CloudCpWorkspaceReviewSearchQuery,
	CloudCpWorkspaceReviewSearchResponse,
	CloudCpWorkspaceReviewTreeResponse,
	CloudCpFileReferenceResolveRequest,
	CloudCpFileReferenceResolution,
	CloudCpTerminalTicketRequest,
	CloudCpTerminalTicketResponse,
	CloudCpUpdateProjectRequest,
	CloudCpUpdateSessionPreferencesRequest,
	CloudCpMovePreviewResponse,
	CloudCpMoveExportResponse,
	CloudCpMoveExportResult,
	CloudCpMoveExportRunning,
} from "./types";

const API_PREFIX = "/api/cloud/v1";

export interface CloudCpClientOptions {
	/** Control-plane origin, e.g. "https://cloud.example.com". A trailing slash is tolerated. */
	baseUrl: string;
	/** Returns the current bearer token, or null when signed out. Called per request. */
	getToken: () => Promise<string | null>;
	/** Transport override; defaults to the global fetch. */
	fetchImpl?: typeof fetch;
	/**
	 * Called whenever a request is rejected with 403. A 403 from the control
	 * plane means the caller is not a member of the org the request was scoped
	 * to ("You do not have access to this organization") — i.e. the app's
	 * selected org is stale (membership changed). The renderer wires this to
	 * re-resolve the current org so callers stop hammering a dead org.
	 */
	onForbidden?: () => void;
	/**
	 * Called when the control plane refuses work for plan reasons (no plan, slots
	 * full, usage limit, the free hour used). `request` names the refused call by
	 * method and path (under /api/cloud/v1, without the query), so a refusal can
	 * be tied to the session it named.
	 */
	onPlanRefused?: (code: string, request: { method: string; path: string }) => void;
}

export interface CloudCpRequestOptions {
	signal?: AbortSignal;
}

export interface CloudCpMoveRepositories {
	repositories?: boolean;
}

/**
 * Options for calls the control plane requires an `Idempotency-Key` header on
 * (create project, create session, send message). A random UUID is generated
 * when the caller does not pin one; pin it to make client-side retries safe.
 */
export interface CloudCpMutationOptions extends CloudCpRequestOptions {
	idempotencyKey?: string;
}

export interface CloudCpArtifactCommentsListOptions extends CloudCpRequestOptions {
	/** The link version to read; omit for the current one. */
	version?: number;
	/** Every version's threads, in place of one version's. */
	allVersions?: boolean;
	/** The ETag of the copy the caller has; sent as If-None-Match. */
	etag?: string;
}

export interface CloudCpSessionEventsOptions {
	/** Invoked once per parsed event, in stream order. */
	onEvent: (event: CloudCpClientEvent) => void;
	/** Invoked on setup or mid-stream failure. Aborts via `signal` are silent. */
	onError?: (error: CloudCpError) => void;
	/** Aborting closes the stream and resolves the subscription promise. */
	signal?: AbortSignal;
	/** Resume strictly after this sequence; omit to replay from the beginning. */
	after?: number;
}

export interface CloudCpNotificationEventsOptions {
	onEvent: (event: import("./types").CloudCpNotificationEvent) => void;
	onError?: (error: CloudCpError) => void;
	signal?: AbortSignal;
	after?: number;
}

export interface CloudCpSideChatEventsOptions extends Omit<CloudCpNotificationEventsOptions, "onEvent"> {
	onEvent: (event: CloudCpSideChatEvent) => void;
	/** Invoked once the control plane accepted the stream, before any event. */
	onOpen?: () => void;
}

export interface CloudCpClient {
	me(options?: CloudCpRequestOptions): Promise<CloudCpMeResponse>;
	createOrganization(
		body: CloudCpCreateOrganizationRequest,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpCreateOrganizationResponse>;
	listMyInvitations(options?: CloudCpRequestOptions): Promise<CloudCpInvitationsResponse>;
	/** The organization's active members; any member may read them. */
	listOrgMembers(orgId: string, options?: CloudCpRequestOptions): Promise<CloudCpOrgMembersResponse>;

	listProjects(
		orgId: string,
		query?: CloudCpProjectListQuery,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpProjectListResponse>;
	createProject(
		orgId: string,
		body: CloudCpCreateProjectRequest,
		options?: CloudCpMutationOptions,
	): Promise<CloudCpProjectResponse>;
	getProject(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<CloudCpProjectResponse>;
	updateProjectSettings(orgId: string, projectId: string, body: CloudCpProjectSettingsRequest, options?: CloudCpRequestOptions): Promise<CloudCpProjectResponse>;
	/** GET /orgs/{orgId}/projects/{projectId}/environment: values only for an owner or admin. */
	getProjectEnvironment(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<CloudCpProjectEnvironment>;
	/** PUT /orgs/{orgId}/projects/{projectId}/environment: replaces them as a whole; owners and admins only. */
	putProjectEnvironment(orgId: string, projectId: string, variables: Record<string, string>, options?: CloudCpRequestOptions): Promise<CloudCpProjectEnvironment>;
	/** Write-only secrets (offered when offering.features lists secrets): no route returns a value. */
	listSecrets(orgId: string, scope: CloudCpSecretScope, options?: CloudCpRequestOptions): Promise<CloudCpSecretList>;
	createSecret(orgId: string, scope: CloudCpSecretScope, body: CloudCpCreateSecretRequest, options?: CloudCpRequestOptions): Promise<CloudCpSecret>;
	updateSecret(orgId: string, scope: CloudCpSecretScope, name: string, revision: string, body: CloudCpUpdateSecretRequest, options?: CloudCpRequestOptions): Promise<CloudCpSecret>;
	deleteSecret(orgId: string, scope: CloudCpSecretScope, name: string, revision: string, options?: CloudCpRequestOptions): Promise<void>;
	listCommandRuns(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpCommandRunList>;
	runCommand(orgId: string, sessionId: string, body: CloudCpRunCommandRequest, options: CloudCpRequestOptions & { idempotencyKey: string }): Promise<CloudCpCommandRun>;
	getCommandRun(orgId: string, sessionId: string, runId: string, options?: CloudCpRequestOptions): Promise<CloudCpCommandRun>;
	stopCommandRun(orgId: string, sessionId: string, runId: string, options?: CloudCpRequestOptions): Promise<CloudCpCommandRun>;
	getProjectIntakeStatus(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<CloudCpProjectIntakeStatus>;
	getBrowserSignins(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<CloudCpBrowserSignins>;
	/** The organization's automations, newest first (offered when offering.features lists automations). */
	listAutomations(orgId: string, query?: { projectId?: string; limit?: number; cursor?: string }, options?: CloudCpRequestOptions): Promise<CloudCpAutomationList>;
	/** Saves an automation that runs as the caller, with their coding-agent credential. */
	createAutomation(orgId: string, body: CloudCpCreateAutomationRequest, options?: CloudCpRequestOptions): Promise<{ automation: CloudCpAutomation }>;
	/** Changes an automation; any change but enabled makes the caller the person it runs as. */
	updateAutomation(orgId: string, automationId: string, body: CloudCpUpdateAutomationRequest, options?: CloudCpRequestOptions): Promise<{ automation: CloudCpAutomation }>;
	deleteAutomation(orgId: string, automationId: string, options?: CloudCpRequestOptions): Promise<void>;
	/** The caller's custom model connections here (offered when offering.features lists custom-model-endpoints). */
	listCustomModelConnections(orgId: string, options?: CloudCpRequestOptions): Promise<CloudCpCustomModelConnectionList>;
	/** Saves a connection; the answer says whether the endpoint listed its models. */
	createCustomModelConnection(orgId: string, body: CloudCpCreateCustomModelConnectionRequest, options?: CloudCpRequestOptions): Promise<CloudCpCustomModelConnectionResponse>;
	/** Changes a connection; manualModels replaces the whole list. */
	updateCustomModelConnection(orgId: string, connectionId: string, body: CloudCpUpdateCustomModelConnectionRequest, options?: CloudCpRequestOptions): Promise<CloudCpCustomModelConnectionResponse>;
	deleteCustomModelConnection(orgId: string, connectionId: string, options?: CloudCpRequestOptions): Promise<void>;
	/** Lists the endpoint's models again now. */
	refreshCustomModelConnection(orgId: string, connectionId: string, options?: CloudCpRequestOptions): Promise<CloudCpCustomModelConnectionResponse>;
	/** Sends the endpoint one minimal request for the model and records the outcome; costs the endpoint's owner a few tokens. */
	verifyCustomModel(orgId: string, connectionId: string, body: CloudCpVerifyCustomModelRequest, options?: CloudCpRequestOptions): Promise<CloudCpVerifyCustomModelResponse>;
	listAutomationRuns(orgId: string, automationId: string, query?: { limit?: number; cursor?: string }, options?: CloudCpRequestOptions): Promise<CloudCpAutomationRunList>;
	/** Runs an automation now, as the caller. */
	runAutomationNow(orgId: string, automationId: string, options?: CloudCpMutationOptions): Promise<{ run: CloudCpAutomationRun }>;
	setAutomationSubscription(orgId: string, automationId: string, subscribed: boolean, options?: CloudCpRequestOptions): Promise<{ subscribed: boolean }>;
	listGoals(orgId: string, query?: { projectId?: string }, options?: CloudCpRequestOptions): Promise<CloudCpGoalList>;
	createGoal(orgId: string, body: CloudCpCreateGoalRequest, options?: CloudCpRequestOptions): Promise<CloudCpGoalEnvelope>;
	updateGoal(orgId: string, goalId: string, body: CloudCpUpdateGoalRequest, options?: CloudCpRequestOptions): Promise<CloudCpGoalEnvelope>;
	deleteGoal(orgId: string, goalId: string, options?: CloudCpRequestOptions): Promise<void>;
	goalAction(orgId: string, goalId: string, action: CloudCpGoalAction, options?: CloudCpRequestOptions): Promise<CloudCpGoalEnvelope>;
	addGoalStep(orgId: string, goalId: string, body: CloudCpGoalStepInput, options?: CloudCpRequestOptions): Promise<CloudCpGoalEnvelope>;
	updateGoalStep(orgId: string, goalId: string, stepId: string, body: CloudCpUpdateGoalStepRequest, options?: CloudCpRequestOptions): Promise<CloudCpGoalEnvelope>;
	deleteGoalStep(orgId: string, goalId: string, stepId: string, options?: CloudCpRequestOptions): Promise<CloudCpGoalEnvelope>;
	retryGoalStep(orgId: string, goalId: string, stepId: string, options?: CloudCpRequestOptions): Promise<CloudCpGoalEnvelope>;
	/** The organization's keys for scripts, CI jobs and bots; owners and admins only. */
	listServiceKeys(orgId: string, options?: CloudCpRequestOptions): Promise<CloudCpServiceKeyList>;
	/** Makes a key; its secret is in this answer only. */
	createServiceKey(orgId: string, body: CloudCpCreateServiceKeyRequest, options?: CloudCpRequestOptions): Promise<CloudCpCreatedServiceKey>;
	setServiceKeyComputers(orgId: string, keyId: string, body: CloudCpSetServiceKeyComputersInput, options?: CloudCpRequestOptions): Promise<void>;
	revokeServiceKey(orgId: string, keyId: string, options?: CloudCpRequestOptions): Promise<void>;
	updateProject(
		orgId: string,
		projectId: string,
		body: CloudCpUpdateProjectRequest,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpProjectResponse>;
	deleteProject(
		orgId: string,
		projectId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpProjectDeletedResponse>;

	listSessions(
		orgId: string,
		query?: CloudCpListSessionsQuery,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpSessionListResponse>;
	createSession(
		orgId: string,
		body: CloudCpCreateSessionRequest,
		options?: CloudCpMutationOptions,
	): Promise<CloudCpSessionResponse>;
	getSession(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpSessionResponse>;
	/** Rename a session for everyone who sees it. */
	renameSession(orgId: string, sessionId: string, displayName: string, options?: CloudCpRequestOptions): Promise<CloudCpSessionResponse>;
	/** Pin or unpin a session in the caller's own sidebar. */
	setSessionPinned(orgId: string, sessionId: string, pinned: boolean, options?: CloudCpRequestOptions): Promise<CloudCpSessionPinResponse>;
	/** Make a folder and file sessions in it; a folder that already has the name is used. */
	createSessionFolder(orgId: string, projectId: string, name: string, sessionIds: string[]): Promise<{ folder: CloudCpSessionFolder; created: boolean }>;
	renameSessionFolder(orgId: string, projectId: string, folderId: string, name: string): Promise<void>;
	/** Delete a folder; its sessions stay. */
	deleteSessionFolder(orgId: string, projectId: string, folderId: string): Promise<void>;
	/** File sessions in a folder, or with null take them out of theirs. */
	assignSessionFolder(orgId: string, projectId: string, folderId: string | null, sessionIds: string[]): Promise<void>;
	/** Stop or turn back on the run of a turn its agent's usage limit holds, at the reset. */
	setSessionAgentUsageLimitAutoResume(orgId: string, sessionId: string, turnId: string, enabled: boolean, options?: CloudCpRequestOptions): Promise<CloudCpSessionAgentUsageLimitResponse>;
	/** Run a turn its agent's usage limit holds again now, ahead of the queue. */
	resumeSessionAgentUsageLimit(orgId: string, sessionId: string, turnId: string, options?: CloudCpRequestOptions): Promise<CloudCpSessionAgentUsageLimitResponse>;
	createSessionArtifactAccess(
		orgId: string,
		sessionId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpArtifactAccessResponse>;
	/** A short-lived path that serves one of a session's chat renders to a sandboxed frame, without a bearer header. */
	createSessionRenderAccess(
		orgId: string,
		sessionId: string,
		renderId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpRenderAccessResponse>;
	/** The links other people shared with the signed-in person, by email or team. */
	listSharedArtifacts(options?: CloudCpRequestOptions): Promise<{ artifacts: CloudCpSharedArtifact[] }>;
	/** A link's details with a contentUrl that opens its file for the signed-in person; 404 when it does not open for them. */
	viewArtifactShare(linkId: string, options?: CloudCpRequestOptions): Promise<CloudCpArtifactShareView>;
	/**
	 * Every comment thread on one version of a share link (default: its current
	 * one). Pass the last ETag to get notModified instead of the list when
	 * nothing changed. 404 when the link does not open for the caller; 409
	 * artifact_share_version_unknown for a version it never had.
	 */
	listArtifactShareComments(linkId: string, options?: CloudCpArtifactCommentsListOptions): Promise<CloudCpArtifactCommentsResult>;
	/** Starts a thread on an element; retrying with the same clientId returns the same thread. */
	createArtifactShareThread(linkId: string, body: CloudCpArtifactThreadCreateRequest, options?: CloudCpRequestOptions): Promise<CloudCpArtifactCommentThread>;
	/** Replies to a thread; retrying with the same clientId returns the same comment. */
	replyArtifactShareThread(linkId: string, threadId: string, body: CloudCpArtifactReplyRequest, options?: CloudCpRequestOptions): Promise<CloudCpArtifactComment>;
	/** Resolves or reopens a thread. */
	setArtifactShareThreadStatus(linkId: string, threadId: string, status: CloudCpArtifactCommentThreadStatus, options?: CloudCpRequestOptions): Promise<CloudCpArtifactCommentThread>;
	/** Edits the caller's own comment; 403 forbidden for anyone else's. */
	editArtifactShareComment(linkId: string, commentId: string, body: CloudCpArtifactCommentEditRequest, options?: CloudCpRequestOptions): Promise<CloudCpArtifactComment>;
	/** Deletes a comment (its author or the link's owner); a thread left with none goes too. */
	deleteArtifactShareComment(linkId: string, commentId: string, options?: CloudCpRequestOptions): Promise<void>;
	/** Owner only, after a successful Send to agent: marks the thread sent. */
	markArtifactShareThreadSent(linkId: string, threadId: string, options?: CloudCpRequestOptions): Promise<CloudCpArtifactCommentThread>;
	listSessionArtifacts(
		orgId: string,
		sessionId: string,
		options?: CloudCpRequestOptions,
	): Promise<{ artifacts: CloudCpSessionArtifact[] }>;
	/** Saves an edit of one artifact file made in the app; 409 artifact_changed when the file changed since it was read. */
	saveSessionArtifact(orgId: string, sessionId: string, body: CloudCpSaveArtifactRequest, options?: CloudCpRequestOptions): Promise<{ artifact: CloudCpSessionArtifact }>;
	/** The kept versions of one artifact file, newest (the committed file) first. */
	listSessionArtifactVersions(orgId: string, sessionId: string, path: string, options?: CloudCpRequestOptions): Promise<{ versions: CloudCpArtifactVersionSummary[] }>;
	getSessionArtifactVersion(orgId: string, sessionId: string, path: string, version: number, options?: CloudCpRequestOptions): Promise<CloudCpArtifactVersion>;
	/** Makes a kept version the committed file again, as a new version. */
	restoreSessionArtifactVersion(orgId: string, sessionId: string, path: string, version: number, options?: CloudCpRequestOptions): Promise<{ artifact: CloudCpSessionArtifact }>;
	/** Starts the agent again in a live session whose terminal agent exited. */
	restartSessionAgent(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<{ requested: boolean }>;
	/** What exportSessionMove would push now. Changes nothing. */
	previewSessionMove(orgId: string, sessionId: string, options?: CloudCpRequestOptions & CloudCpMoveRepositories & { looseFiles?: boolean }): Promise<CloudCpMovePreviewResponse>;
	/**
	 * Stops the session's agent, commits its uncommitted work and pushes its
	 * branch, for an AO daemon's move/import. An export still running after
	 * about 50 s answers running, with its moveId; moveId waits on that export.
	 * newMoveId names the export this starts, so a cancel can name it too.
	 */
	exportSessionMove(orgId: string, sessionId: string, options?: CloudCpRequestOptions & CloudCpMoveRepositories & { moveId?: string; newMoveId?: string; looseFilesId?: string }): Promise<CloudCpMoveExportResult>;
	/** Waits on an export exportSessionMove started and answers as it does. */
	getSessionMoveExport(orgId: string, sessionId: string, moveId: string, options?: CloudCpRequestOptions & CloudCpMoveRepositories): Promise<CloudCpMoveExportResult>;
	/** Ends the move moveId names: a running export stops, and the agent it stopped starts again. */
	cancelSessionMove(orgId: string, sessionId: string, moveId: string, options?: CloudCpRequestOptions): Promise<CloudCpSessionMoveCancelled>;
	getSessionStart(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpSessionStartResponse>;
	/** Chat messages across the organization's sessions the caller can see that contain query. */
	searchChats(orgId: string, query: { query: string; limit?: number }, options?: CloudCpRequestOptions): Promise<CloudCpChatSearchResponse>;
	/** Deletes one artifact file from cloud storage and the session's worker. */
	deleteSessionArtifact(orgId: string, sessionId: string, path: string, options?: CloudCpRequestOptions): Promise<void>;
	updateSessionPreferences(
		orgId: string,
		sessionId: string,
		body: CloudCpUpdateSessionPreferencesRequest,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpSessionResponse>;
	inspectSessionReviewerHarnesses(
		orgId: string,
		sessionId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpHarnessInspectResponse>;
	installSessionReviewerHarness(
		orgId: string,
		sessionId: string,
		harness: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpHarnessStatus>;
	/**
	 * The release of each harness CLI the org's new sessions run, the newest
	 * release, and the last install of a chosen one (any member). `refresh`
	 * looks the newest releases up again. An older control plane answers 404.
	 */
	listOrgHarnessVersions(orgId: string, query?: { refresh?: boolean }, options?: CloudCpRequestOptions): Promise<CloudCpHarnessVersionsResponse>;
	/** Have the org's new sessions run `expectedVersion` of a harness (org admins). */
	installOrgHarnessVersion(orgId: string, agent: string, expectedVersion: string, options?: CloudCpRequestOptions): Promise<CloudCpHarnessVersion>;
	/** Have the org's new sessions run the AO-tested release of a harness again (org admins). */
	resetOrgHarnessVersion(orgId: string, agent: string, options?: CloudCpRequestOptions): Promise<CloudCpHarnessVersion>;
	/** The terminal chat a session had before it moved to Chat, with its output when asked for. */
	getSavedTerminal(orgId: string, sessionId: string, output: boolean, options?: CloudCpRequestOptions): Promise<CloudCpSavedTerminal>;
	getInterfaceTransition(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpInterfaceTransitionStatusResponse>;
	startInterfaceTransition(
		orgId: string,
		sessionId: string,
		body: CloudCpStartInterfaceTransitionRequest,
		options?: CloudCpMutationOptions,
	): Promise<CloudCpStartInterfaceTransitionResponse>;
	cancelInterfaceTransition(
		orgId: string,
		sessionId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpCancelInterfaceTransitionResponse>;
	acknowledgeInterfaceTransitionNotice(
		orgId: string,
		sessionId: string,
		transitionId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpAcknowledgeInterfaceTransitionNoticeResponse>;
	setSessionAutoInjectCI(orgId: string, sessionId: string, autoInjectCI: boolean, options?: CloudCpRequestOptions): Promise<CloudCpSessionResponse>;
	setSessionAutoInjectReview(orgId: string, sessionId: string, autoInjectReview: boolean, options?: CloudCpRequestOptions): Promise<CloudCpSessionResponse>;
	setSessionMergePolicy(orgId: string, sessionId: string, terminateOnPrMerge: boolean, options?: CloudCpRequestOptions): Promise<CloudCpSessionResponse>;
	/** Lists the Coder templates the picker offers (empty when coder is unavailable/unentitled). */
	listCoderTemplates(orgId: string, options?: CloudCpRequestOptions): Promise<CloudCpCoderTemplatesResponse>;
	/**
	 * Lists the rich parameters of a Coder template's active version. An older
	 * control plane without the route answers 404.
	 */
	getCoderTemplateParameters(
		orgId: string,
		templateId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpCoderTemplateParametersResponse>;
	/**
	 * A Coder template's parameters with draft values applied, so a parameter
	 * the template declares only for some value of another appears once it
	 * applies. An older control plane without the route answers 404 or 405.
	 */
	evaluateCoderTemplateParameters(
		orgId: string,
		templateId: string,
		values: Readonly<Record<string, string>>,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpCoderTemplateParametersResponse>;
	/** Reads the org's bring-your-own-Coder connection (non-secret fields only; the API token is never returned). */
	getOrgCoderConfig(orgId: string, options?: CloudCpRequestOptions): Promise<CloudCpOrgCoderConfigResponse>;
	/** The org's plan, its limits, and usage against them. */
	getBilling(orgId: string, options?: CloudCpRequestOptions): Promise<CloudCpBillingSummary>;
	/** The account's usage credits and its ledger (404 CREDITS_DISABLED on a control plane without credits). */
	getCredits(orgId: string, options?: CloudCpRequestOptions): Promise<CloudCpCreditLedger>;
	/** A Stripe Checkout URL that buys `credits` whole credits at the current price. */
	createCreditCheckout(orgId: string, credits: number, options?: CloudCpRequestOptions): Promise<CloudCpBillingLinkResponse>;
	/** Turns running on credits past the plan's usage limits on or off (owners and admins; 403 otherwise). */
	setCreditOverflow(orgId: string, enabled: boolean, options?: CloudCpRequestOptions): Promise<{ enabled: boolean }>;
	/**
	 * Whether the deployment offers the free first hour, and how long it is.
	 * Public: it needs no sign-in (main reads it without a token).
	 */
	getPublicFreeCloud(options?: CloudCpRequestOptions): Promise<CloudCpPublicFreeCloud>;
	/** The deployment's paid plans and prices. Public: it needs no sign-in (main reads it without a token). */
	getPublicPlans(options?: CloudCpRequestOptions): Promise<CloudCpPublicPlans>;
	/**
	 * A Stripe Checkout URL that subscribes the org to `plan`. Admins only. `interval: "year"`
	 * subscribes at the plan's yearly price; send it only for an offer that carries `yearly`,
	 * since a control plane without yearly billing refuses the field.
	 */
	createBillingCheckout(orgId: string, plan: string, options?: CloudCpRequestOptions & { interval?: CloudCpBillingInterval }): Promise<CloudCpBillingLinkResponse>;
	/**
	 * A Stripe Customer Portal URL for changing plan, card, or cancelling. Admins only.
	 * `flow: "cancel"` opens the portal straight on cancelling the plan (downgrading to Free).
	 */
	createBillingPortal(orgId: string, flow?: "cancel", options?: CloudCpRequestOptions): Promise<CloudCpBillingLinkResponse>;
	/**
	 * The org's session hours on each of the last `days` local days in `timeZone`, today
	 * included, oldest first. Any member. 404 from a control plane without it or without billing.
	 */
	getDailyBillingUsage(orgId: string, query: { days: number; timeZone: string }, options?: CloudCpRequestOptions): Promise<CloudCpDailyBillingUsage>;
	/** Spend one of the plan's manual resets of the weekly usage limit. Admins only. */
	resetBillingUsage(orgId: string, options?: CloudCpRequestOptions): Promise<CloudCpBillingSummary>;
	/** Heartbeat while a session is on screen, so reading it keeps it awake. */
	touchSessionPresence(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<void>;
	/**
	 * Set the org's default sandbox provider (org admins; only an org offered
	 * more than one provider). "" clears it. Returns the org's updated offering.
	 */
	putOrgSandboxProvider(orgId: string, defaultProvider: string, options?: CloudCpRequestOptions): Promise<CloudCpOffering>;
	/**
	 * Make one of the org's own compute connections its default cloud sandbox
	 * (org owners and admins; 403 ORG_ADMIN_REQUIRED otherwise): new projects
	 * run there, and sessions go there when a project picks nothing, as with
	 * Coder. 409 COMPUTE_CONNECTION_INVALID or COMPUTE_NOT_PREPARED until the
	 * connection can run sessions, 404 BYO_COMPUTE_DISABLED when its provider is
	 * not offered, 404 not_found for another org's. Returns the org's updated
	 * offering. A built-in putOrgSandboxProvider clears it.
	 */
	putOrgDefaultComputeConnection(orgId: string, computeConnectionId: string, options?: CloudCpRequestOptions): Promise<CloudCpOffering>;
	/**
	 * How long the signed-in user's Cloud sessions and their conversation
	 * content are kept. An older control plane without the route answers 404 or
	 * 405; one whose store can't keep the setting answers 501.
	 */
	getDataRetention(options?: CloudCpRequestOptions): Promise<CloudCpDataRetention>;
	/**
	 * Choose how long the signed-in user's Cloud sessions are kept. With
	 * `dryRun` nothing changes; both modes count the sessions the period deletes.
	 */
	putDataRetention(body: CloudCpPutDataRetentionRequest, options?: CloudCpRequestOptions): Promise<CloudCpDataRetentionChange>;
	/**
	 * Records the user's current default worker session interface, which the
	 * workers their orchestrators spawn start in. An older control plane
	 * answers 404 or 405.
	 */
	putDefaultInterface(body: CloudCpPutDefaultInterfaceRequest, options?: CloudCpRequestOptions): Promise<CloudCpPutDefaultInterfaceRequest>;
	/** Saves the org's bring-your-own-Coder connection. Omit the token to keep the stored one. */
	putOrgCoderConfig(
		orgId: string,
		body: CloudCpPutOrgCoderConfigRequest,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpOrgCoderConfigResponse>;
	/** Removes the org's bring-your-own-Coder connection. */
	deleteOrgCoderConfig(orgId: string, options?: CloudCpRequestOptions): Promise<void>;
	/** The compute providers the org may connect its own account of (offered with byo_compute). */
	listComputeProviders(orgId: string, options?: CloudCpRequestOptions): Promise<{ providers: CloudCpComputeProvider[] }>;
	/** The org's own compute connections, without their secrets. */
	listComputeConnections(orgId: string, options?: CloudCpRequestOptions): Promise<{ connections: CloudCpComputeConnection[] }>;
	/** Connects a compute account (admins). The secrets are sent once and never returned. */
	createComputeConnection(orgId: string, body: CloudCpCreateComputeConnectionRequest, options?: CloudCpRequestOptions): Promise<CloudCpComputeConnection>;
	/** Renames a connection or rotates its secrets (admins); a changed key is validated again. */
	updateComputeConnection(orgId: string, connectionId: string, body: CloudCpUpdateComputeConnectionRequest, options?: CloudCpRequestOptions): Promise<CloudCpComputeConnection>;
	/**
	 * Removes a connection (admins); refused with COMPUTE_CONNECTION_IN_USE while
	 * sessions run on it, and without `force` while an ended session's sandbox
	 * on it is not deleted yet. `force` removes it then, leaving such sandboxes
	 * in the customer's account.
	 */
	deleteComputeConnection(orgId: string, connectionId: string, options?: CloudCpRequestOptions & { force?: boolean }): Promise<void>;
	/** Checks a connection with one read-only provider call; answers with its validation state. */
	validateComputeConnection(orgId: string, connectionId: string, options?: CloudCpRequestOptions): Promise<CloudCpComputeConnection>;
	/** Starts preparing the account (AO's base image in it); the list shows its progress. */
	prepareComputeConnection(orgId: string, connectionId: string, options?: CloudCpRequestOptions): Promise<CloudCpComputeConnection>;
	/** Lists the sessions an orchestrator spawned, with each child's pull requests. */
	listSessionChildren(
		orgId: string,
		sessionId: string,
		query?: CloudCpListQuery,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpSessionChildrenResponse>;
	listSessionPullRequests(
		orgId: string,
		sessionId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpSessionPullRequestsResponse>;
	getSessionReviewState(
		orgId: string,
		sessionId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpSessionReviewState>;
	triggerSessionReviews(
		orgId: string,
		sessionId: string,
		request?: CloudCpTriggerReviewsRequest,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpSessionReviewState>;
	cancelSessionReviews(
		orgId: string,
		sessionId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpSessionReviewState>;
	mergePullRequest(orgId: string, sessionId: string, number: number, prUrl: string, expectedHeadSha: string, options?: CloudCpRequestOptions): Promise<{ status: string }>;
	/** Ask a shared project's owner to merge a pull request this person may not merge. */
	requestPullRequestMerge(orgId: string, sessionId: string, number: number, prUrl: string, options?: CloudCpRequestOptions): Promise<{ mergeRequest: CloudCpMergeRequest }>;
	/** A pull request's details in local AO's shapes: description, labels, requested reviewers, commits, conversation, every check and review thread. */
	getPullRequestDetails(orgId: string, sessionId: string, number: number, prUrl: string, options?: CloudCpRequestOptions): Promise<CloudCpPullRequestDetails>;
	/** Posts a comment, or a reply in a review thread, as the person. */
	postPullRequestComment(orgId: string, sessionId: string, number: number, input: { prUrl: string; body: string; threadId?: string }, options?: CloudCpRequestOptions): Promise<unknown>;
	resolvePullRequestThread(orgId: string, sessionId: string, number: number, threadId: string, prUrl: string, options?: CloudCpRequestOptions): Promise<{ ok: boolean }>;
	/** Marks ready, converts to draft, closes or reopens a pull request as the person. */
	changePullRequestState(orgId: string, sessionId: string, number: number, input: { prUrl: string; action: "ready" | "draft" | "close" | "reopen" }, options?: CloudCpRequestOptions): Promise<{ ok: boolean }>;
	mergeSessionPullRequest(orgId: string, sessionId: string, number: number, input: { prUrl: string; expectedHeadSha: string; method?: "merge" | "squash" | "rebase" }, options?: CloudCpRequestOptions): Promise<{ status: string }>;
	/** A project's merge requests: all for its owner, a guest's own for them. */
	listProjectMergeRequests(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<{ mergeRequests: CloudCpMergeRequest[] }>;
	/** Merge a requested pull request as its owner. */
	approveMergeRequest(orgId: string, requestId: string, expectedHeadSha: string, options?: CloudCpRequestOptions): Promise<{ mergeRequest: CloudCpMergeRequest }>;
	rejectMergeRequest(orgId: string, requestId: string, options?: CloudCpRequestOptions): Promise<{ mergeRequest: CloudCpMergeRequest }>;
	/** Archive a session; `deleteArtifacts` also deletes its artifact files. */
	deleteSession(
		orgId: string,
		sessionId: string,
		/** moveId deletes the session only as the copy that move's export left (409 MOVE_COPY_IN_USE otherwise). */
		options?: CloudCpRequestOptions & { deleteArtifacts?: boolean; moveId?: string },
	): Promise<CloudCpSessionDeletedResponse>;
	resumeSession(
		orgId: string,
		sessionId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpResumeSessionResponse>;
	/**
	 * Turns on or off whether a session paused for the plan's usage window or
	 * week resumes its work on its own (409 SESSION_NOT_PLAN_PAUSED when it is
	 * not paused that way with work to resume).
	 */
	setSessionPausedAutoResume(
		orgId: string,
		sessionId: string,
		enabled: boolean,
		options?: CloudCpRequestOptions,
	): Promise<{ sessionId: string; autoResume: boolean }>;
	requestWorkspaceCheckout(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<{ requested: boolean }>;
	/** Docker-only changed-file summary for a cloud session. */
	getWorkspaceDiff(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpWorkspaceDiff>;
	/** Docker-only selected-file review details for a cloud session. */
	readWorkspaceDiffFile(
		orgId: string,
		sessionId: string,
		path: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpWorkspaceDiffFileDetail>;
	getWorkspaceReviewTree(orgId: string, sessionId: string, path?: string, options?: CloudCpRequestOptions): Promise<CloudCpWorkspaceReviewTreeResponse>;
	searchWorkspaceReview(orgId: string, sessionId: string, query: CloudCpWorkspaceReviewSearchQuery, options?: CloudCpRequestOptions): Promise<CloudCpWorkspaceReviewSearchResponse>;
	getWorkspaceReviewRevision(orgId: string, sessionId: string, query: CloudCpWorkspaceReviewRevisionQuery, options?: CloudCpRequestOptions): Promise<CloudCpWorkspaceReviewRevisionResponse>;
	/** Where a sent chat file reference's lines are now. A sibling repository's reference names it in the body. */
	resolveFileReference(orgId: string, sessionId: string, body: CloudCpFileReferenceResolveRequest, options?: CloudCpRequestOptions): Promise<CloudCpFileReferenceResolution>;
	/** Re-provision a deleted session, keeping its conversation and work intact. */
	restoreSession(
		orgId: string,
		sessionId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpRestoreSessionResponse>;
	/** Whether a session can be forked and at which turns, where it came from, and its forks. */
	getSessionForkOptions(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpSessionForkOptions>;
	/** Start a new session from this one at a finished turn (the latest when turnId is omitted). 409 with a FORK_* code when it cannot. */
	forkSession(orgId: string, sessionId: string, body: { turnId?: string }, options?: CloudCpMutationOptions): Promise<CloudCpForkSessionResponse>;
	/**
	 * Re-arm startup for a session whose worker never started: resets the
	 * startup window and retries bootstrap on the existing workspace. 409
	 * `startup_retry_unavailable` when the session is not retryable.
	 */
	retrySessionStartup(
		orgId: string,
		sessionId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpRetrySessionStartupResponse>;

	sendSessionMessage(
		orgId: string,
		sessionId: string,
		body: CloudCpSendMessageRequest,
		/** quotesOthers: the text is not the sender's own, such as a pull request's comment. */
		options?: CloudCpMutationOptions & { quotesOthers?: boolean },
	): Promise<CloudCpSendMessageResponse>;
	sendSessionReviewToWorker(
		orgId: string,
		sessionId: string,
		reviewRunId: string,
		options?: CloudCpMutationOptions,
	): Promise<CloudCpSendMessageResponse>;
	listChatModels(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpChatModelsResponse>;
	/** The `/` menu's skills and commands, answered by the session's worker. */
	listChatSkills(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpChatSkillsResponse>;
	listPersonalSkills(options?: CloudCpRequestOptions): Promise<CloudCpPersonalSkillLibrary>;
	/** Stores a packed skill (gzipped tar) as one synced from this computer. */
	/** DELETE /me/skills/{folder}; with source and device, only that computer's laptop skill. */
	deletePersonalSkill(folder: string, only?: { source: "laptop" | "cloud"; device?: string }, options?: CloudCpRequestOptions): Promise<void>;
	putPersonalSkillSettings(body: { enabled?: boolean; orgIds?: string[]; preloadCount?: number }, options?: CloudCpRequestOptions): Promise<CloudCpPersonalSkillLibrary>;
	/** The next message the person could send after a settled turn; a worker that cannot suggest fails. */
	suggestChatPrompt(orgId: string, sessionId: string, body: CloudCpPromptSuggestionRequest, options?: CloudCpRequestOptions): Promise<CloudCpPromptSuggestionResponse>;
	/** One review conversation's events (a review whose run has interfaceMode chat). */
	listReviewChatEvents(orgId: string, sessionId: string, reviewRunId: string, query?: CloudCpChatEventsQuery, options?: CloudCpRequestOptions): Promise<CloudCpChatEventsResponse>;
	/** Queues a message to the reviewer; a conversation that stopped after its verdict starts again. */
	sendReviewChatMessage(orgId: string, sessionId: string, reviewRunId: string, text: string, options?: CloudCpMutationOptions): Promise<CloudCpSendMessageResponse>;
	interruptReviewChat(orgId: string, sessionId: string, reviewRunId: string, options?: CloudCpRequestOptions): Promise<void>;
	/** The caller's open side chats in a session (their own only). */
	listSideChats(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<{ sideChats: CloudCpSideChat[] }>;
	listSubagents(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<{ subagents: CloudCpSubagent[] }>;
	createSideChat(orgId: string, sessionId: string, body: { label?: string }, options?: CloudCpMutationOptions): Promise<{ sideChat: CloudCpSideChat }>;
	updateSideChat(orgId: string, sessionId: string, sideChatId: string, body: { label?: string; model?: string; reasoningEffort?: string }, options?: CloudCpRequestOptions): Promise<{ sideChat: CloudCpSideChat }>;
	closeSideChat(orgId: string, sessionId: string, sideChatId: string, options?: CloudCpRequestOptions): Promise<void>;
	listSideChatEvents(orgId: string, sessionId: string, sideChatId: string, query?: CloudCpChatEventsQuery, options?: CloudCpRequestOptions): Promise<CloudCpSideChatEventPage>;
	/** Follows one side chat's events live; only where the client can hold a stream open. */
	subscribeSideChatEvents?(orgId: string, sessionId: string, sideChatId: string, options: CloudCpSideChatEventsOptions): Promise<void>;
	sendSideChatMessage(orgId: string, sessionId: string, sideChatId: string, body: CloudCpSideChatMessageRequest, options?: CloudCpMutationOptions): Promise<{ turn: CloudCpSideChatTurn; event: CloudCpSideChatEvent }>;
	interruptSideChat(orgId: string, sessionId: string, sideChatId: string, options?: CloudCpRequestOptions): Promise<void>;
	cancelSideChatTurn(orgId: string, sessionId: string, sideChatId: string, turnId: string, options?: CloudCpRequestOptions): Promise<void>;
	decideSideChatApproval(orgId: string, sessionId: string, sideChatId: string, requestId: string, decisionId: string, options?: CloudCpRequestOptions): Promise<void>;
	resolveSideChatInput(orgId: string, sessionId: string, sideChatId: string, requestId: string, answer: { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }, options?: CloudCpRequestOptions): Promise<void>;
	cancelTurn(
		orgId: string,
		sessionId: string,
		turnId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpCancelTurnResponse>;
	steerTurn(
		orgId: string,
		sessionId: string,
		turnId: string,
		body: CloudCpSteerTurnRequest,
		options?: CloudCpMutationOptions,
	): Promise<CloudCpSteerTurnResponse>;
	/** Replace a queued message's text and files before the agent starts on it; 409 TURN_NOT_QUEUED once it has. */
	editQueuedMessage(
		orgId: string,
		sessionId: string,
		turnId: string,
		body: CloudCpEditQueuedMessageRequest,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpEditQueuedMessageResponse>;
	/**
	 * Steer a message still queued into the running turn (offering queued-steer). Answers the
	 * steer request; chat.turn_steered or chat.turn_steer_failed naming the turn follows.
	 */
	steerQueuedMessage(
		orgId: string,
		sessionId: string,
		turnId: string,
		body: { composerEpoch?: number },
		options?: CloudCpMutationOptions,
	): Promise<CloudCpSteerTurnResponse>;
	/** A second retry of the same turn answers the first. */
	retryTurn(orgId: string, sessionId: string, turnId: string, body: { composerEpoch?: number }, options?: CloudCpMutationOptions): Promise<{ event: CloudCpClientEvent }>;
	rerunEditedMessage(orgId: string, sessionId: string, turnId: string, body: { text: string; composerEpoch?: number }, options?: CloudCpMutationOptions): Promise<CloudCpRerunEditedMessageResponse>;
	getChatBranches(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpChatBranches>;
	activateChatBranch(orgId: string, sessionId: string, branchId: string, options?: CloudCpRequestOptions): Promise<{ branchId: string; event?: CloudCpClientEvent }>;
	/** The agent's next turn starts from a condensed record of the conversation. */
	compactChat(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<{ event: CloudCpClientEvent }>;
	/** Take back a message still queued, never stopping a turn that left the queue; 409 TURN_NOT_QUEUED once it has (offering queued-delete). */
	deleteQueuedMessage(
		orgId: string,
		sessionId: string,
		turnId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpCancelTurnResponse & {
		/** The agent is taking the message as a steer: its answer decides (deleted, or delivered). */
		pending?: boolean;
	}>;
	decideChatApproval(orgId: string, sessionId: string, requestId: string, decisionId: string, options?: CloudCpRequestOptions): Promise<{ ok: boolean }>;
	resolveChatInput(orgId: string, sessionId: string, requestId: string, answer: { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }, options?: CloudCpRequestOptions): Promise<{ ok: boolean }>;
	/** Takes a shared session's composer lease, or renews it when already held. */
	acquireComposer(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpComposerAnswer>;
	/** Extends a held grant; `typing` reports a keystroke since the last renewal. */
	renewComposer(orgId: string, sessionId: string, epoch: number, typing: boolean, options?: CloudCpRequestOptions): Promise<CloudCpComposerAnswer>;
	releaseComposer(orgId: string, sessionId: string, epoch: number, options?: CloudCpRequestOptions): Promise<CloudCpComposerAnswer>;
	/** Gets in line for the composer lease. */
	requestComposerTurn(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpComposerAnswer>;
	leaveComposerQueue(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpComposerAnswer>;
	/** Takes the lease from its holder (session creator, org owners and admins). */
	takeOverComposer(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpComposerAnswer>;
	/** Sets the model and settings the session's turns run with (its owner only). */
	setSessionChatSettings(orgId: string, sessionId: string, settings: CloudCpSessionChatSettings, options?: CloudCpRequestOptions): Promise<{ chatSettings: CloudCpSessionChatSettings }>;
	/** Who is in each of these sessions that someone has shared; the rest are left out. */
	listSessionParticipants(orgId: string, sessionIds: readonly string[], options?: CloudCpRequestOptions): Promise<{ sessions: CloudCpSharedSessionParticipants[] }>;
	/** Shares the holder's draft and caret live with the session; counts as a keystroke. */
	publishComposerDraft(orgId: string, sessionId: string, epoch: number, text: string, cursor: number, options?: CloudCpRequestOptions): Promise<CloudCpComposerAnswer>;
	/** Shares what the caller is writing with the session (`collaboration`); an empty text removes it. */
	publishSessionDraft(orgId: string, sessionId: string, draft: { text: string; cursor: number; typing: boolean; hidden?: boolean }, options?: CloudCpRequestOptions): Promise<void>;
	/** What someone is writing. With `after`, waits up to 20 s for it to differ from that revision. */
	readSessionDraft(orgId: string, sessionId: string, userId: string, after?: number, options?: CloudCpRequestOptions): Promise<{ draft: CloudCpSessionDraft }>;
	/** Shows the others the text selected in an artifact, or clears it. */
	publishSessionSelection(orgId: string, sessionId: string, selection: CloudCpArtifactSelection | undefined, options?: CloudCpRequestOptions): Promise<void>;
	/** Asks the owner to let the caller, who can only view, write in this session. */
	askToWrite(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<{ writeRequest: CloudCpWriteRequest }>;
	decideWriteRequest(orgId: string, requestId: string, decision: "approve" | "decline", options?: CloudCpRequestOptions): Promise<{ writeRequest: CloudCpWriteRequest }>;
	/** Stops one task of the session's `backgroundTasks`; 409 when it already ended or cannot be stopped. */
	stopBackgroundTask(orgId: string, sessionId: string, taskId: string, options?: CloudCpRequestOptions): Promise<{ ok: boolean }>;
	createShareLink(orgId: string, projectId: string, body: CloudCpCreateShareLinkRequest, options?: CloudCpRequestOptions): Promise<{ link: CloudCpShareLink }>;
	listShareLinks(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<{ links: CloudCpShareLink[] }>;
	/**
	 * Turns a link off. With removeJoined, the people who joined by it lose
	 * that access too (a control plane that reports joinedCount honours it),
	 * and the answer says how many grants that changed. A plain revoke, or an
	 * older control plane, answers 204 with no body: removedGrants is absent.
	 */
	revokeShareLink(orgId: string, projectId: string, linkId: string, options?: CloudCpRequestOptions & { removeJoined?: boolean }): Promise<{ removedGrants?: number }>;
	/** Turns a share link's token into the caller's own access grant. */
	redeemShareLink(orgId: string, token: string, options?: CloudCpRequestOptions): Promise<{ shared: CloudCpSharedProject }>;
	/** Redeems a link by its short code, which names no organization. */
	redeemShareLinkCode(code: string, options?: CloudCpRequestOptions): Promise<{ shared: CloudCpSharedProject }>;
	listSharedProjects(options?: CloudCpRequestOptions): Promise<{ shared: CloudCpSharedProject[] }>;
	/** The sessions of a project shared with the caller that their grant reaches. */
	listSharedProjectSessions(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<{ sessions: CloudCpSession[] }>;
	/**
	 * Leaves a project shared with the caller, and everything of it shared
	 * with them: their own access (shared directly, or from a link they
	 * opened) ends, and a team's share stops reaching them while they stay in
	 * the team. Sessions shared with them on their own go too (a control plane
	 * from before that keeps them). Leaving again is a no-op. A workspace
	 * member gets 409 share_leave_member; a control plane without the route
	 * answers 404.
	 */
	leaveSharedProject(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<void>;
	/** Leaves one shared session, even one reached through its whole project; the project stays. */
	leaveSharedSession(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<void>;
	/** The workspace's teams. */
	listTeams(orgId: string, options?: CloudCpRequestOptions): Promise<{ teams: CloudCpTeam[] }>;
	createTeam(orgId: string, body: { name: string; members?: CloudCpTeamMemberInput[] }, options?: CloudCpRequestOptions): Promise<CloudCpTeamDetail>;
	getTeam(orgId: string, teamId: string, options?: CloudCpRequestOptions): Promise<CloudCpTeamDetail>;
	renameTeam(orgId: string, teamId: string, name: string, options?: CloudCpRequestOptions): Promise<CloudCpTeamDetail>;
	deleteTeam(orgId: string, teamId: string, options?: CloudCpRequestOptions): Promise<void>;
	teamImpact(orgId: string, teamId: string, options?: CloudCpRequestOptions): Promise<CloudCpTeamImpact>;
	addTeamMembers(orgId: string, teamId: string, members: CloudCpTeamMemberInput[], options?: CloudCpRequestOptions): Promise<CloudCpTeamDetail>;
	updateTeamMember(orgId: string, teamId: string, memberId: string, role: "owner" | "member", options?: CloudCpRequestOptions): Promise<CloudCpTeamDetail>;
	removeTeamMember(orgId: string, teamId: string, memberId: string, options?: CloudCpRequestOptions): Promise<void>;
	teamMemberImpact(orgId: string, teamId: string, memberId: string, options?: CloudCpRequestOptions): Promise<CloudCpTeamImpact>;
	/** Restores what a team member left of the team's shares; team managers only (403 otherwise). */
	reinviteTeamMember(orgId: string, teamId: string, memberId: string, options?: CloudCpRequestOptions): Promise<CloudCpTeamDetail>;
	/** The teams the caller is in, in every workspace. */
	listMyTeams(options?: CloudCpRequestOptions): Promise<{ teams: CloudCpTeam[] }>;
	getMyTeam(teamId: string, options?: CloudCpRequestOptions): Promise<CloudCpTeamDetail>;
	leaveTeam(teamId: string, options?: CloudCpRequestOptions): Promise<void>;
	leaveTeamImpact(teamId: string, options?: CloudCpRequestOptions): Promise<CloudCpTeamImpact>;
	/** Teams and known people for the share dialog's people field. */
	listShareCandidates(orgId: string, query: string, options?: CloudCpRequestOptions): Promise<{ candidates: CloudCpShareCandidate[] }>;
	/** Shares a session or a whole project directly with teams and people. */
	createShareGrants(orgId: string, projectId: string, body: CloudCpCreateShareGrantsRequest, options?: CloudCpRequestOptions): Promise<{ entries: CloudCpShareEntry[] }>;
	/** Everyone with access to a session (sessionId) or a whole project. */
	getShareAccess(orgId: string, projectId: string, sessionId: string | undefined, options?: CloudCpRequestOptions): Promise<CloudCpShareAccess>;
	/** A team's members and what each can do in the session or project. */
	getTeamShareAccess(orgId: string, projectId: string, sessionId: string | undefined, teamId: string, options?: CloudCpRequestOptions): Promise<{ members: CloudCpTeamMemberAccess[] }>;
	updateShareEntry(orgId: string, projectId: string, grantId: string, body: { role: CloudCpShareRole; modeCap?: "read-only" | "standard" | "trusted" }, options?: CloudCpRequestOptions): Promise<{ entry: CloudCpShareEntry }>;
	/** Stops a grant of any kind: a link redemption, a person, an email or a team. */
	revokeShareGrant(orgId: string, projectId: string, grantId: string, options?: CloudCpRequestOptions): Promise<void>;
	listChatEvents(
		orgId: string,
		sessionId: string,
		query?: CloudCpChatEventsQuery,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpChatEventsResponse>;
	/**
	 * Subscribe to the session's live SSE stream. Resolves when the stream ends
	 * (server close or abort); failures are reported through `onError`, never as
	 * a rejection, so fire-and-forget callers cannot leak unhandled rejections.
	 */
	subscribeSessionEvents(orgId: string, sessionId: string, options: CloudCpSessionEventsOptions): Promise<void>;
	listNotifications(orgId: string, query?: CloudCpNotificationListQuery, options?: CloudCpRequestOptions): Promise<CloudCpNotificationListResponse>;
	listNotificationEvents(orgId: string, after?: number, options?: CloudCpRequestOptions): Promise<CloudCpNotificationEventsResponse>;
	markNotificationsRead(orgId: string, notificationIds?: string[], options?: CloudCpRequestOptions): Promise<{ updated: number }>;
	subscribeNotificationEvents(orgId: string, options: CloudCpNotificationEventsOptions): Promise<void>;
	/** The caller's notifications from every organization, a mentioned guest's included. */
	listMyNotifications(query?: CloudCpNotificationListQuery, options?: CloudCpRequestOptions): Promise<CloudCpNotificationListResponse>;
	/** Marks some of the caller's notifications read, in any organization: ids, all, or one session's mentions. */
	changeMyNotificationState(change: CloudCpMyNotificationStateChange, options?: CloudCpRequestOptions): Promise<{ updated: number }>;
	/** Which notifications alert the caller on the desktop and the phone. */
	getMyNotificationPreferences(options?: CloudCpRequestOptions): Promise<CloudCpNotificationPreferences>;
	/** Changes some of them; answers every preference after the change. */
	setMyNotificationPreferences(change: Partial<CloudCpNotificationPreferences>, options?: CloudCpRequestOptions): Promise<CloudCpNotificationPreferences>;
	/** The people and teams a session's @ menu offers; names only, and only people who can open the session. */
	listMentionCandidates(orgId: string, sessionId: string, query?: CloudCpMentionCandidatesQuery, options?: CloudCpRequestOptions): Promise<CloudCpMentionCandidates>;
	/** The session's asides as the caller sees them: each tagged message's reply count, unread dot and mute. */
	listSessionAsides(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpAsideListResponse>;
	/** One aside: the message that started it and a page of its replies, oldest first. */
	getSessionAside(orgId: string, sessionId: string, asideId: string, query?: CloudCpAsideThreadQuery, options?: CloudCpRequestOptions): Promise<CloudCpAsideThread>;
	/** Replies in an aside; anyone who can open the session may, a viewer too. The agent reads it only when the thread is sent with it (sendToAgent). */
	replyToSessionAside(orgId: string, sessionId: string, asideId: string, body: CloudCpAsideReplyRequest, options?: CloudCpRequestOptions): Promise<{ reply?: CloudCpAsideReply; aside?: CloudCpAside; sentMessage?: CloudCpAsideSentMessage }>;
	/** Starts a comment thread on one message, with its first comment. Nothing reaches the agent until the thread is sent to it. */
	createSessionAside(orgId: string, sessionId: string, body: CloudCpAsideCreateRequest, options?: CloudCpRequestOptions): Promise<{ aside: CloudCpAside; reply: CloudCpAsideReply }>;
	/** Resolves a comment thread without telling the agent. */
	resolveSessionAside(orgId: string, sessionId: string, asideId: string, options?: CloudCpRequestOptions): Promise<CloudCpAside>;
	/** Reopens a resolved comment thread. */
	reopenSessionAside(orgId: string, sessionId: string, asideId: string, options?: CloudCpRequestOptions): Promise<CloudCpAside>;
	/** Edits one of the caller's own comments. */
	editSessionAsideReply(orgId: string, sessionId: string, asideId: string, replyId: string, body: { text: string; mentions?: CloudCpMentionToken[] }, options?: CloudCpRequestOptions): Promise<{ reply: CloudCpAsideReply }>;
	/** Deletes one of the caller's own comments (the first one of a comment thread deletes the thread). */
	deleteSessionAsideReply(orgId: string, sessionId: string, asideId: string, replyId: string, options?: CloudCpRequestOptions): Promise<void>;
	/** Marks the aside read for the caller, with its reply notification. */
	markSessionAsideRead(orgId: string, sessionId: string, asideId: string, options?: CloudCpRequestOptions): Promise<CloudCpAside>;
	/** Mutes or unmutes the aside's replies for the caller. */
	muteSessionAside(orgId: string, sessionId: string, asideId: string, muted: boolean, options?: CloudCpRequestOptions): Promise<CloudCpAside>;
	/** Marks the aside unread for the caller from the newest comment by someone else ("Mark unread"). */
	markSessionAsideUnread(orgId: string, sessionId: string, asideId: string, options?: CloudCpRequestOptions): Promise<CloudCpAside>;
	/** The threads view: the caller's comment threads across their organizations, unread first (GET /me/comment-threads). */
	listMyCommentThreads(query?: CloudCpCommentThreadQuery, options?: CloudCpRequestOptions): Promise<CloudCpCommentThreadPage>;
	/** How many open threads are unread for the caller, for the Threads badge. */
	countMyUnreadCommentThreads(options?: CloudCpRequestOptions): Promise<{ count: number }>;

	createTerminalTicket(
		orgId: string,
		sessionId: string,
		body: CloudCpTerminalTicketRequest,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpTerminalTicketResponse>;

	listUserProviderConnections(options?: CloudCpRequestOptions): Promise<CloudCpProviderConnectionsResponse>;
	/** The models a new task for this agent runs with in this organization. 409 MODEL_CATALOG_UNAVAILABLE: none for this agent. */
	listUserAgentModels(orgId: string, agent: CloudCpAgentProvider, options?: CloudCpRequestOptions): Promise<CloudCpChatModelsResponse>;
	putUserAgentConnection(
		agent: CloudCpAgentProvider,
		body: CloudCpPutAgentConnectionRequest,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpProviderConnectionResponse>;
	deleteUserAgentConnection(agent: string, options?: CloudCpRequestOptions): Promise<void>;
	/** The caller's accounts for every coding agent (when /me reports agentAccounts). */
	listAgentAccounts(options?: CloudCpRequestOptions): Promise<CloudCpAgentAccountsResponse>;
	/** Model tokens each of the caller's accounts used in a window (when /me reports agentAccounts). Cursor accounts never appear. */
	getAgentAccountTokenUsage(query: { since?: string; until?: string }, options?: CloudCpRequestOptions): Promise<CloudCpAgentAccountTokenUsageResponse>;
	/** Every hourly row of the model tokens the caller's accounts used in a window, per session and model. Cursor sessions never appear. */
	listTokenUsageHours(query: { since?: string; until?: string }, options?: CloudCpRequestOptions): Promise<CloudCpTokenUsageHoursResponse>;
	/** Each account's latest plan-usage reading; refresh asks the vendor first where it can (Codex). */
	listAgentAccountLimits(query?: { refresh?: boolean }, options?: CloudCpRequestOptions): Promise<CloudCpAgentAccountLimitsResponse>;
	/** Saves a login or key as another account; the agent's first account becomes its default. 409 AGENT_ACCOUNT_DUPLICATE: already saved. */
	addAgentAccount(body: CloudCpAddAgentAccountRequest, options?: CloudCpRequestOptions): Promise<CloudCpAgentAccountResponse>;
	/** Sends color only when given: a control plane from before account colors refuses it. 409 AGENT_ACCOUNT_COLOR_TAKEN: another account of the agent uses it. */
	updateAgentAccount(accountId: string, change: CloudCpUpdateAgentAccountRequest, options?: CloudCpRequestOptions): Promise<CloudCpAgentAccountResponse>;
	/** 409 AGENT_ACCOUNT_IN_USE: a live session runs on it. */
	removeAgentAccount(accountId: string, options?: CloudCpRequestOptions): Promise<void>;
	makeAgentAccountDefault(accountId: string, options?: CloudCpRequestOptions): Promise<CloudCpAgentAccountResponse>;
	/** Signs an account in again: the login must be the same one, of the same kind. */
	replaceAgentAccountCredential(accountId: string, body: CloudCpPutAgentConnectionRequest, options?: CloudCpRequestOptions): Promise<CloudCpAgentAccountResponse>;
	getSessionAgentAccount(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpSessionAgentAccount>;
	/** Moves the session's agent to another of its creator's accounts: an interface transition in the session's current interface. */
	switchSessionAgentAccount(
		orgId: string,
		sessionId: string,
		body: CloudCpSwitchSessionAgentAccountRequest,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpStartInterfaceTransitionResponse>;
	/** Removes a GitHub token saved before Cloud reached GitHub through the App (DELETE /me/github-pat). */
	deleteGitHubPAT(options?: CloudCpRequestOptions): Promise<void>;
	listGitHubRepos(options?: CloudCpRequestOptions): Promise<CloudCpGitHubReposResponse>;

	// GitHub App connect flow. See the type comments in ./types for the flow.
	startGitHubInstallation(
		orgId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpStartGitHubInstallationResponse>;
	getGitHubUser(options?: CloudCpRequestOptions): Promise<CloudCpGitHubUserConnection>;
	listGitHubInstallations(
		orgId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpGitHubInstallationsResponse>;
	syncGitHubInstallation(
		orgId: string,
		installationId: string,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpSyncGitHubInstallationResponse>;
	listGitHubRepositories(
		orgId: string,
		query?: CloudCpListQuery,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpGitHubRepositoriesPage>;
	createGitHubProject(
		orgId: string,
		body: CloudCpCreateGitHubProjectRequest,
		options?: CloudCpMutationOptions,
	): Promise<CloudCpProjectResponse>;
	/**
	 * An empty private GitHub repository for a local folder, granted to the org
	 * (POST /orgs/{orgId}/github/repositories). Answers 200 with created false
	 * for an empty repository of that name that already existed.
	 */
	createGitHubRepository(
		orgId: string,
		body: CloudCpCreateGitHubRepositoryRequest,
		options?: CloudCpRequestOptions,
	): Promise<CloudCpCreateGitHubRepositoryResponse>;
	/** A project without a repository (POST /orgs/{orgId}/projects/standalone). */
	createStandaloneProject(
		orgId: string,
		body: CloudCpCreateStandaloneProjectRequest,
		options?: CloudCpMutationOptions,
	): Promise<CloudCpProjectResponse>;
	/** An Orchestrator V2 orchestrator: a project with no repository yet, the caller's own (POST /orgs/{orgId}/orchestrators). */
	createOrchestrator(orgId: string, body: CloudCpCreateOrchestratorRequest, options?: CloudCpMutationOptions): Promise<CloudCpProjectResponse>;
	/** PATCH /orgs/{orgId}/projects/{projectId}/bot: the orchestrator's name, look, objective and setup state. */
	setOrchestratorIdentity(orgId: string, projectId: string, body: CloudCpSetOrchestratorIdentityRequest, options?: CloudCpRequestOptions): Promise<CloudCpProjectResponse>;
	/** PATCH /orgs/{orgId}/projects/{projectId}/orchestrator-mode: V1 or V2, for everyone in the project. */
	setOrchestratorMode(orgId: string, projectId: string, mode: "v1" | "v2", options?: CloudCpRequestOptions): Promise<CloudCpProjectResponse>;
	/** GET /orgs/{orgId}/projects/{projectId}/routines: what its V2 orchestrator does on a schedule. */
	listProjectRoutines(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<CloudCpProjectRoutineList>;
	/** POST /orgs/{orgId}/projects/{projectId}/routines/{routineId}/pause */
	pauseProjectRoutine(orgId: string, projectId: string, routineId: string, paused: boolean, options?: CloudCpRequestOptions): Promise<CloudCpProjectRoutineList>;
	/** GET /orgs/{orgId}/projects/{projectId}/needs-you: what waits for the user there (orchestrator.needs-you). */
	listNeedsYou(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<CloudCpNeedsYouList>;
	/** GET /orgs/{orgId}/projects/{projectId}/follow-ups: the reminders and watches its V2 orchestrator set up (orchestrator.follow-ups). */
	listProjectFollowUps(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<CloudCpProjectFollowUpList>;
	/** POST /orgs/{orgId}/projects/{projectId}/follow-ups/{followUpId}/cancel */
	cancelProjectFollowUp(orgId: string, projectId: string, followUpId: string, options?: CloudCpRequestOptions): Promise<CloudCpProjectFollowUpList>;
	/** GET /orgs/{orgId}/projects/{projectId}/repos: every repository, its main one first. */
	listProjectRepositories(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<{ repositories: CloudCpProjectRepository[] }>;
	/** POST /orgs/{orgId}/projects/{projectId}/repos: adds one repository the organization grants. */
	addProjectRepository(orgId: string, projectId: string, githubRepositoryId: string, options?: CloudCpRequestOptions): Promise<CloudCpProjectRepositoryChange>;
	listRepositoryRequests(orgId: string, projectId: string, query?: { status?: "all" | "pending"; sessionId?: string }, options?: CloudCpRequestOptions): Promise<{ repositoryRequests: CloudCpRepositoryRequest[] }>;
	approveRepositoryRequest(orgId: string, requestId: string, options?: CloudCpRequestOptions): Promise<CloudCpProjectRepositoryChange & { repositoryRequest: CloudCpRepositoryRequest }>;
	declineRepositoryRequest(orgId: string, requestId: string, options?: CloudCpRequestOptions): Promise<{ repositoryRequest: CloudCpRepositoryRequest }>;
	/** DELETE /orgs/{orgId}/projects/{projectId}/repos/{name}: removes one repository by folder name. */
	removeProjectRepository(orgId: string, projectId: string, name: string, options?: CloudCpRequestOptions): Promise<CloudCpProjectRepositoryChange>;
	/** POST /orgs/{orgId}/projects/{projectId}/orchestrator/ensure-chat: brings the orchestrator to Chat. */
	ensureChatOrchestrator(orgId: string, projectId: string, body?: CloudCpEnsureChatRequest, options?: CloudCpRequestOptions): Promise<CloudCpEnsureChatResult>;
	/** A standalone agent: its own project and its one worker session (POST /orgs/{orgId}/standalone-agents). */
	createStandaloneAgent(
		orgId: string,
		body: CloudCpCreateStandaloneAgentRequest,
		options?: CloudCpMutationOptions,
	): Promise<CloudCpStandaloneAgentResponse>;
}

/** A value per key; an array repeats the key once per item. */
type QueryParams = Record<string, string | number | readonly string[] | undefined>;

interface SendOptions {
	body?: unknown;
	query?: QueryParams;
	signal?: AbortSignal;
	idempotencyKey?: string;
	accept?: string;
	headers?: Record<string, string>;
	/** Non-2xx statuses returned to the caller instead of thrown (e.g. 304). */
	passStatuses?: readonly number[];
	/**
	 * A 403 here is about the resource (someone else's comment), not a stale
	 * org, so it must not trigger onForbidden's org re-resolution.
	 */
	resourceForbidden?: boolean;
}

function buildUrl(baseUrl: string, path: string, query?: QueryParams): string {
	let url = `${baseUrl.replace(/\/+$/, "")}${API_PREFIX}${path}`;
	if (query !== undefined) {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(query)) {
			if (Array.isArray(value)) {
				for (const item of value) params.append(key, item);
			} else if (value !== undefined) {
				params.set(key, String(value));
			}
		}
		const search = params.toString();
		if (search !== "") url += `?${search}`;
	}
	return url;
}

/** Build one path segment from a caller-supplied identifier. */
function seg(value: string): string {
	return encodeURIComponent(value);
}

/** A view of another branch or a pull request still being prepared: asked again after Retry-After. */
export const VIEW_PREPARING_CODE = "WORKSPACE_VIEW_PREPARING";
export const VIEW_PREPARING_RETRIES = 3;

/** Waits as long as the control plane asked before the next try; an abort ends the wait. */
export async function waitForPreparingView(error: CloudCpError, signal: AbortSignal | null | undefined): Promise<void> {
	await new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, error.retryAfterMs ?? 3_000);
		signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
	});
}

/** Error codes the control plane uses when a plan does not allow the request. */
export const PLAN_REFUSAL_CODES: ReadonlySet<string> = new Set([
	"PLAN_REQUIRED",
	// The free first hour is used: a trial (or plan) is what lets it run again.
	"FREE_CLOUD_USED",
	"ORCHESTRATOR_SLOTS_FULL",
	"WORKER_SLOTS_FULL",
	"SESSION_LIMIT_REACHED",
	"WINDOW_LIMIT_REACHED",
	"WEEKLY_LIMIT_REACHED",
]);

/** A move export's answer: the move, or (202) the export still running with when to ask again. */
async function moveExportResult(answer: Promise<Response>): Promise<CloudCpMoveExportResult> {
	const response = await answer;
	const body = (await response.json()) as CloudCpMoveExportResponse | Omit<CloudCpMoveExportRunning, "retryAfterMs">;
	if (response.status !== 202) return body as CloudCpMoveExportResponse;
	return { ...(body as Omit<CloudCpMoveExportRunning, "retryAfterMs">), status: "running", retryAfterMs: retryAfterMs(response.headers.get("retry-after")) };
}

/** A Retry-After header (seconds, or an HTTP date) as milliseconds from `now`. */
export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
	const header = value?.trim();
	if (!header) return undefined;
	if (/^\d+$/.test(header)) return Number(header) * 1_000;
	const at = Date.parse(header);
	return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

export async function errorFromResponse(response: Response): Promise<CloudCpError> {
	let message = statusOnlyCloudCpMessage(response.status);
	let code: string | undefined;
	let requestId: string | undefined;
	let details: Record<string, unknown> | undefined;
	try {
		const body = (await response.json()) as Partial<CloudCpErrorEnvelope> | null;
		if (typeof body?.message === "string" && body.message !== "") {
			message = body.message;
		} else if (typeof body?.error === "string" && body.error !== "") {
			message = body.error;
		}
		if (typeof body?.code === "string" && body.code !== "") code = body.code;
		if (typeof body?.requestId === "string" && body.requestId !== "") requestId = body.requestId;
		if (body?.details && typeof body.details === "object" && !Array.isArray(body.details)) details = body.details;
	} catch {
		// Non-JSON or empty body: keep the status-derived message.
	}
	const options = { status: response.status, code, requestId, details, retryAfterMs: retryAfterMs(response.headers.get("retry-after")) };
	return response.status === 401 ? new CloudCpAuthError(message, options) : new CloudCpError(message, options);
}

function toCloudCpError(error: unknown): CloudCpError {
	if (error instanceof CloudCpError) return error;
	const message = error instanceof Error ? error.message : String(error);
	return new CloudCpError(message, { status: 0, cause: error });
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

function newIdempotencyKey(): string {
	return crypto.randomUUID();
}

/** The longest description the control plane takes for a new GitHub repository, in characters. */
export const MAX_GITHUB_REPOSITORY_DESCRIPTION = 350;

/**
 * A settings write without config.layout: a project is created a workspace or
 * not, and the control plane refuses any settings write that names a layout,
 * even the one the project already has.
 */
function withoutProjectLayout(body: CloudCpProjectSettingsRequest): CloudCpProjectSettingsRequest {
	if (!body.config || !("layout" in body.config)) return body;
	const { layout: _layout, ...config } = body.config as Record<string, unknown>;
	return { ...body, config: config as CloudCpProjectSettingsRequest["config"] };
}

/**
 * This computer's time zone, such as Asia/Kolkata, sent with a message so a
 * routine an orchestrator adds for the sender runs in it without asking. None
 * when the zone can't be read.
 */
export function userTimezoneHeaders(): Record<string, string> | undefined {
	try {
		const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		return zone ? { "X-AO-Timezone": zone } : undefined;
	} catch {
		return undefined;
	}
}

export function createCloudCpClient(options: CloudCpClientOptions): CloudCpClient {
	const { baseUrl, getToken, onForbidden, onPlanRefused } = options;
	// Wrap the default so the global fetch is never invoked detached from its
	// realm (Chromium throws "Illegal invocation" for a bare fetch reference).
	const doFetch: typeof fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));

	async function send(method: string, path: string, init: SendOptions = {}): Promise<Response> {
		const token = await getToken();
		if (token === null || token === "") {
			throw new CloudCpAuthError("No cloud control-plane token is available. Sign in and try again.", {
				status: 401,
				code: "no_token",
			});
		}
		const headers = new Headers({
			Authorization: `Bearer ${token}`,
			Accept: init.accept ?? "application/json",
		});
		if (init.body !== undefined) headers.set("Content-Type", "application/json");
		if (init.idempotencyKey !== undefined) headers.set("Idempotency-Key", init.idempotencyKey);
		for (const [name, value] of Object.entries(init.headers ?? {})) headers.set(name, value);
		const response = await doFetch(buildUrl(baseUrl, path, init.query), {
			method,
			headers,
			body: init.body === undefined ? undefined : JSON.stringify(init.body),
			signal: init.signal,
		});
		if (!response.ok && init.passStatuses?.includes(response.status) !== true) {
			// A 403 means the selected org is stale (membership changed) — notify so
			// the renderer re-resolves the current org instead of stranding every
			// org-scoped call. Fire before throwing so callers still see the error.
			if (response.status === 403 && init.resourceForbidden !== true) onForbidden?.();
			const error = await errorFromResponse(response);
			if (error.code && PLAN_REFUSAL_CODES.has(error.code)) onPlanRefused?.(error.code, { method, path });
			throw error;
		}
		return response;
	}

	async function requestJson<T>(method: string, path: string, init: SendOptions = {}): Promise<T> {
		const response = await send(method, path, init);
		return (await response.json()) as T;
	}

	// A view of another branch or a pull request may first fetch through the
	// session's git proxy for longer than the load balancer waits; the control
	// plane then answers WORKSPACE_VIEW_PREPARING (429, a busy answer with
	// Retry-After, not a server error) and keeps the fetch running, so asking
	// again shortly finds it done.
	async function requestView<T>(method: string, path: string, init: SendOptions = {}): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await requestJson<T>(method, path, init);
			} catch (error) {
				if (!(error instanceof CloudCpError) || error.code !== VIEW_PREPARING_CODE || attempt >= VIEW_PREPARING_RETRIES || init.signal?.aborted) throw error;
				await waitForPreparingView(error, init.signal);
				if (init.signal?.aborted) throw error;
			}
		}
	}

	async function requestVoid(method: string, path: string, init: SendOptions = {}): Promise<void> {
		await send(method, path, init);
	}

	async function subscribeSessionEvents(
		orgId: string,
		sessionId: string,
		subscribeOptions: CloudCpSessionEventsOptions,
	): Promise<void> {
		const { onEvent, onError, signal, after } = subscribeOptions;
		const fail = (error: unknown): void => {
			if (signal?.aborted === true || isAbortError(error)) return;
			onError?.(toCloudCpError(error));
		};

		let response: Response;
		try {
			response = await send("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/events`, {
				query: { after },
				signal,
				accept: "text/event-stream",
			});
		} catch (error) {
			fail(error);
			return;
		}
		if (response.body === null) {
			fail(
				new CloudCpError("The event stream response has no body.", {
					status: response.status,
				}),
			);
			return;
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		const parser = createSseFrameParser();
		const deliver = (data: string): void => {
			let event: CloudCpClientEvent;
			try {
				event = JSON.parse(data) as CloudCpClientEvent;
			} catch {
				fail(new CloudCpError("The event stream sent a frame with malformed JSON.", { status: 200 }));
				return;
			}
			onEvent(event);
		};
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (value !== undefined) {
					for (const frame of parser.push(decoder.decode(value, { stream: true }))) deliver(frame.data);
				}
				if (done) break;
			}
			for (const frame of parser.push(decoder.decode())) deliver(frame.data);
			for (const frame of parser.flush()) deliver(frame.data);
		} catch (error) {
			fail(error);
		} finally {
			reader.releaseLock();
		}
	}

	async function subscribeNotificationEvents(orgId: string, subscribeOptions: CloudCpNotificationEventsOptions): Promise<void> {
		const { onEvent, onError, signal, after } = subscribeOptions;
		const fail = (error: unknown): void => {
			if (signal?.aborted === true || isAbortError(error)) return;
			onError?.(toCloudCpError(error));
		};
		let response: Response;
		try {
			response = await send("GET", `/orgs/${seg(orgId)}/notification-events`, { query: { after }, signal, accept: "text/event-stream" });
		} catch (error) { fail(error); return; }
		if (response.body === null) { fail(new CloudCpError("The notification stream response has no body.", { status: response.status })); return; }
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		const parser = createSseFrameParser();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (value !== undefined) for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
					try { onEvent(JSON.parse(frame.data)); } catch { fail(new CloudCpError("The notification stream sent a frame with malformed JSON.", { status: 200 })); }
				}
				if (done) break;
			}
		} catch (error) { fail(error); } finally { reader.releaseLock(); }
	}

	return {
		me: (o) => requestJson("GET", "/me", { signal: o?.signal }),
		createOrganization: (body, o) => requestJson("POST", "/orgs", { body, signal: o?.signal }),
		listMyInvitations: (o) => requestJson("GET", "/invitations", { signal: o?.signal }),
		listOrgMembers: (orgId, o) => requestJson("GET", `/orgs/${seg(orgId)}/members`, { signal: o?.signal }),

		listProjects: (orgId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects`, {
				query: { limit: query?.limit, cursor: query?.cursor, standaloneAgents: query?.standaloneAgents },
				signal: o?.signal,
			}),
		createProject: (orgId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/projects`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		updateProject: (orgId, projectId, body, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/projects/${seg(projectId)}`, {
				body,
				signal: o?.signal,
			}),
		getProject: (orgId, projectId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}`, { signal: o?.signal }),
		updateProjectSettings: (orgId, projectId, body, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/settings`, {
				body: withoutProjectLayout(body),
				signal: o?.signal,
				headers: { "X-AO-Client-Agents": CLOUD_AGENT_PROVIDERS.join(",") },
			}),
		getProjectEnvironment: (orgId, projectId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/environment`, { signal: o?.signal }),
		putProjectEnvironment: (orgId, projectId, variables, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/environment`, { body: { variables }, signal: o?.signal }),
		listSecrets: (orgId, scope, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}${secretsPath(scope)}`, { signal: o?.signal }),
		createSecret: (orgId, scope, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}${secretsPath(scope)}`, { body, signal: o?.signal }),
		updateSecret: (orgId, scope, name, revision, body, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}${secretsPath(scope)}/${seg(name)}`, { body, headers: { "If-Match": revision }, signal: o?.signal }),
		deleteSecret: (orgId, scope, name, revision, o) =>
			requestVoid("DELETE", `/orgs/${seg(orgId)}${secretsPath(scope)}/${seg(name)}`, { headers: { "If-Match": revision }, signal: o?.signal }),
		listCommandRuns: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/command-runs`, { signal: o?.signal }),
		runCommand: (orgId, sessionId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/command-runs`, { body, signal: o.signal, idempotencyKey: o.idempotencyKey }),
		getCommandRun: (orgId, sessionId, runId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/command-runs/${seg(runId)}`, { signal: o?.signal }),
		stopCommandRun: (orgId, sessionId, runId, o) =>
			requestJson("DELETE", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/command-runs/${seg(runId)}`, { signal: o?.signal }),
		getProjectIntakeStatus: (orgId, projectId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/intake`, { signal: o?.signal }),
		getBrowserSignins: (orgId, projectId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/browser-signins`, { signal: o?.signal }),
		listAutomations: (orgId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/automations`, {
				query: { projectId: query?.projectId, limit: query?.limit, cursor: query?.cursor },
				signal: o?.signal,
			}),
		createAutomation: (orgId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/automations`, { body, signal: o?.signal }),
		updateAutomation: (orgId, automationId, body, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/automations/${seg(automationId)}`, { body, signal: o?.signal }),
		deleteAutomation: (orgId, automationId, o) =>
			requestVoid("DELETE", `/orgs/${seg(orgId)}/automations/${seg(automationId)}`, { signal: o?.signal }),
		listCustomModelConnections: (orgId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/custom-model-connections`, { signal: o?.signal }),
		createCustomModelConnection: (orgId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/custom-model-connections`, { body, signal: o?.signal }),
		updateCustomModelConnection: (orgId, connectionId, body, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/custom-model-connections/${seg(connectionId)}`, { body, signal: o?.signal }),
		deleteCustomModelConnection: (orgId, connectionId, o) =>
			requestVoid("DELETE", `/orgs/${seg(orgId)}/custom-model-connections/${seg(connectionId)}`, { signal: o?.signal }),
		refreshCustomModelConnection: (orgId, connectionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/custom-model-connections/${seg(connectionId)}/refresh`, { signal: o?.signal }),
		verifyCustomModel: (orgId, connectionId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/custom-model-connections/${seg(connectionId)}/models/verify`, { body, signal: o?.signal }),
		listAutomationRuns: (orgId, automationId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/automations/${seg(automationId)}/runs`, {
				query: { limit: query?.limit, cursor: query?.cursor },
				signal: o?.signal,
			}),
		runAutomationNow: (orgId, automationId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/automations/${seg(automationId)}/runs`, {
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		setAutomationSubscription: (orgId, automationId, subscribed, o) =>
			requestJson(subscribed ? "PUT" : "DELETE", `/orgs/${seg(orgId)}/automations/${seg(automationId)}/subscription`, { signal: o?.signal }),
		listGoals: (orgId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/goals`, { query: { projectId: query?.projectId }, signal: o?.signal }),
		createGoal: (orgId, body, o) => requestJson("POST", `/orgs/${seg(orgId)}/goals`, { body, signal: o?.signal }),
		updateGoal: (orgId, goalId, body, o) => requestJson("PATCH", `/orgs/${seg(orgId)}/goals/${seg(goalId)}`, { body, signal: o?.signal }),
		deleteGoal: (orgId, goalId, o) => requestVoid("DELETE", `/orgs/${seg(orgId)}/goals/${seg(goalId)}`, { signal: o?.signal }),
		goalAction: (orgId, goalId, action, o) => requestJson("POST", `/orgs/${seg(orgId)}/goals/${seg(goalId)}/${action}`, { signal: o?.signal }),
		addGoalStep: (orgId, goalId, body, o) => requestJson("POST", `/orgs/${seg(orgId)}/goals/${seg(goalId)}/steps`, { body, signal: o?.signal }),
		updateGoalStep: (orgId, goalId, stepId, body, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/goals/${seg(goalId)}/steps/${seg(stepId)}`, { body, signal: o?.signal }),
		deleteGoalStep: (orgId, goalId, stepId, o) =>
			requestJson("DELETE", `/orgs/${seg(orgId)}/goals/${seg(goalId)}/steps/${seg(stepId)}`, { signal: o?.signal }),
		retryGoalStep: (orgId, goalId, stepId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/goals/${seg(goalId)}/steps/${seg(stepId)}/retry`, { signal: o?.signal }),
		listServiceKeys: (orgId, o) => requestJson("GET", `/orgs/${seg(orgId)}/service-keys`, { signal: o?.signal }),
		createServiceKey: (orgId, body, o) => requestJson("POST", `/orgs/${seg(orgId)}/service-keys`, { body, signal: o?.signal }),
		setServiceKeyComputers: (orgId, keyId, body, o) =>
			requestVoid("PUT", `/orgs/${seg(orgId)}/service-keys/${seg(keyId)}/computers`, { body, signal: o?.signal }),
		revokeServiceKey: (orgId, keyId, o) =>
			requestVoid("DELETE", `/orgs/${seg(orgId)}/service-keys/${seg(keyId)}`, { signal: o?.signal }),
		deleteProject: (orgId, projectId, o) =>
			requestJson("DELETE", `/orgs/${seg(orgId)}/projects/${seg(projectId)}`, {
				signal: o?.signal,
			}),

		listSessions: (orgId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions`, {
				query: {
					projectId: query?.projectId,
					limit: query?.limit,
					cursor: query?.cursor,
				},
				signal: o?.signal,
			}),
		createSession: (orgId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		getSession: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}`, { signal: o?.signal }),
		renameSession: (orgId, sessionId, displayName, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}`, { body: { displayName }, signal: o?.signal }),
		setSessionPinned: (orgId, sessionId, pinned, o) =>
			requestJson(pinned ? "POST" : "DELETE", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/pin`, { signal: o?.signal }),
		createSessionFolder: (orgId, projectId, name, sessionIds) =>
			requestJson("POST", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/session-folders`, { body: { name, sessionIds } }),
		renameSessionFolder: (orgId, projectId, folderId, name) =>
			requestVoid("PATCH", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/session-folders/${seg(folderId)}`, { body: { name } }),
		deleteSessionFolder: (orgId, projectId, folderId) =>
			requestVoid("DELETE", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/session-folders/${seg(folderId)}`),
		assignSessionFolder: (orgId, projectId, folderId, sessionIds) =>
			requestVoid("POST", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/session-folders/assign`, { body: { ...(folderId ? { folderId } : {}), sessionIds } }),
		setSessionAgentUsageLimitAutoResume: (orgId, sessionId, turnId, enabled, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/agent-usage-limit/auto-resume`, { body: { turnId, enabled }, signal: o?.signal }),
		resumeSessionAgentUsageLimit: (orgId, sessionId, turnId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/agent-usage-limit/resume`, { body: { turnId }, signal: o?.signal }),
		createSessionArtifactAccess: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/artifacts/access`, { signal: o?.signal }),
		createSessionRenderAccess: (orgId, sessionId, renderId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/renders/${seg(renderId)}/access`, { signal: o?.signal }),
		listSharedArtifacts: (o) => requestJson("GET", "/me/shared-artifacts", { signal: o?.signal }),
		// A 403 is about the link (not shared with this person), not a stale org.
		viewArtifactShare: (linkId, o) => requestJson("POST", `/artifact-shares/${seg(linkId)}/view`, { resourceForbidden: true, signal: o?.signal }),
		listArtifactShareComments: async (linkId, o) => {
			const response = await send("GET", `/artifact-shares/${seg(linkId)}/comments`, {
				query: { version: o?.version, versions: o?.allVersions ? "all" : undefined },
				headers: o?.etag === undefined ? undefined : { "If-None-Match": o.etag },
				passStatuses: [304],
				resourceForbidden: true,
				signal: o?.signal,
			});
			const etag = response.headers.get("ETag");
			if (response.status === 304) return { notModified: true, etag: etag ?? o?.etag ?? "" };
			return { notModified: false, etag, snapshot: await response.json() };
		},
		createArtifactShareThread: (linkId, body, o) =>
			requestJson("POST", `/artifact-shares/${seg(linkId)}/comments/threads`, { body, resourceForbidden: true, signal: o?.signal }),
		replyArtifactShareThread: (linkId, threadId, body, o) =>
			requestJson("POST", `/artifact-shares/${seg(linkId)}/comments/threads/${seg(threadId)}/replies`, { body, resourceForbidden: true, signal: o?.signal }),
		setArtifactShareThreadStatus: (linkId, threadId, status, o) =>
			requestJson("PATCH", `/artifact-shares/${seg(linkId)}/comments/threads/${seg(threadId)}`, { body: { status }, resourceForbidden: true, signal: o?.signal }),
		editArtifactShareComment: (linkId, commentId, body, o) =>
			requestJson("PATCH", `/artifact-shares/${seg(linkId)}/comments/${seg(commentId)}`, { body, resourceForbidden: true, signal: o?.signal }),
		deleteArtifactShareComment: (linkId, commentId, o) =>
			requestVoid("DELETE", `/artifact-shares/${seg(linkId)}/comments/${seg(commentId)}`, { resourceForbidden: true, signal: o?.signal }),
		markArtifactShareThreadSent: (linkId, threadId, o) =>
			requestJson("POST", `/artifact-shares/${seg(linkId)}/comments/threads/${seg(threadId)}/sent`, { resourceForbidden: true, signal: o?.signal }),
		listSessionArtifacts: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/artifacts`, { signal: o?.signal }),
		saveSessionArtifact: (orgId, sessionId, body, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/artifacts/content`, { body, signal: o?.signal }),
		listSessionArtifactVersions: (orgId, sessionId, path, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/artifacts/versions`, { query: { path }, signal: o?.signal }),
		getSessionArtifactVersion: (orgId, sessionId, path, version, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/artifacts/versions/${seg(String(version))}`, { query: { path }, signal: o?.signal }),
		restoreSessionArtifactVersion: (orgId, sessionId, path, version, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/artifacts/versions/restore`, { body: { path, version }, signal: o?.signal }),
		restartSessionAgent: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/agent/restart`, { signal: o?.signal }),
		previewSessionMove: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/move/preview`, { query: { repositories: o?.repositories ? "true" : undefined, looseFiles: o?.looseFiles ? "true" : undefined }, signal: o?.signal }),
		exportSessionMove: (orgId, sessionId, o) =>
			moveExportResult(send("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/move/export`, { query: { moveId: o?.moveId, newMoveId: o?.newMoveId, repositories: o?.repositories ? "true" : undefined, looseFilesId: o?.looseFilesId, copyArtifacts: "true" }, signal: o?.signal })),
		getSessionMoveExport: (orgId, sessionId, moveId, o) =>
			moveExportResult(send("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/move/export/${seg(moveId)}`, { query: { repositories: o?.repositories ? "true" : undefined, copyArtifacts: "true" }, signal: o?.signal })),
		cancelSessionMove: (orgId, sessionId, moveId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/move/cancel`, { query: { moveId }, signal: o?.signal }),
		getSessionStart: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/start`, { signal: o?.signal }),
		searchChats: (orgId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/chat-search`, { query: { q: query.query, limit: query.limit }, signal: o?.signal }),
		deleteSessionArtifact: (orgId, sessionId, path, o) =>
			requestVoid("DELETE", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/artifacts?path=${encodeURIComponent(path)}`, { signal: o?.signal }),
		getSavedTerminal: (orgId, sessionId, output, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/saved-terminal`, { query: { output: output ? "true" : undefined }, signal: o?.signal }),
		getInterfaceTransition: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/interface-transition`, { signal: o?.signal }),
		startInterfaceTransition: (orgId, sessionId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/interface-transition`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		cancelInterfaceTransition: (orgId, sessionId, o) =>
			requestJson("DELETE", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/interface-transition`, {
				signal: o?.signal,
			}),
		acknowledgeInterfaceTransitionNotice: (orgId, sessionId, transitionId, o) =>
			requestJson(
				"PUT",
				`/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/interface-transition/${seg(transitionId)}/notice-acknowledgement`,
				{ signal: o?.signal },
			),
		setSessionAutoInjectCI: (orgId, sessionId, autoInjectCI, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/auto-inject-ci`, { body: { autoInjectCI }, signal: o?.signal }),
		setSessionAutoInjectReview: (orgId, sessionId, autoInjectReview, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/auto-inject-review`, { body: { autoInjectReview }, signal: o?.signal }),
		setSessionMergePolicy: (orgId, sessionId, terminateOnPrMerge, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/merge-policy`, { body: { terminateOnPrMerge }, signal: o?.signal }),
		updateSessionPreferences: (orgId, sessionId, body, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/preferences`, { body, signal: o?.signal }),
		inspectSessionReviewerHarnesses: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/reviewer-harnesses`, { signal: o?.signal }),
		installSessionReviewerHarness: (orgId, sessionId, harness, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/reviewer-harnesses/${seg(harness)}/install`, {
				signal: o?.signal,
			}),
		listOrgHarnessVersions: (orgId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/harness-versions`, {
				query: { refresh: query?.refresh ? "true" : undefined },
				signal: o?.signal,
			}),
		installOrgHarnessVersion: (orgId, agent, expectedVersion, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/harness-versions/${seg(agent)}/install`, {
				body: { method: "ao-cloud", operation: "update", expectedVersion },
				signal: o?.signal,
			}),
		resetOrgHarnessVersion: (orgId, agent, o) =>
			requestJson("DELETE", `/orgs/${seg(orgId)}/harness-versions/${seg(agent)}`, { signal: o?.signal }),
		listCoderTemplates: (orgId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sandbox/coder/templates`, { signal: o?.signal }),
		getCoderTemplateParameters: (orgId, templateId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/coder-templates/${seg(templateId)}/parameters`, { signal: o?.signal }),
		evaluateCoderTemplateParameters: (orgId, templateId, values, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/coder-templates/${seg(templateId)}/parameters/evaluate`, {
				body: { values },
				signal: o?.signal,
			}),
		getOrgCoderConfig: (orgId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/coder-config`, { signal: o?.signal }),
		getBilling: (orgId, o) => requestJson("GET", `/orgs/${seg(orgId)}/billing`, { signal: o?.signal }),
		getCredits: (orgId, o) => requestJson("GET", `/orgs/${seg(orgId)}/billing/credits`, { signal: o?.signal }),
		createCreditCheckout: (orgId, credits, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/billing/credits/checkout`, { body: { credits }, signal: o?.signal }),
		// A 403 here is the role's refusal (owners and admins change it), not a
		// stale org, so it does not re-resolve the org.
		setCreditOverflow: (orgId, enabled, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}/billing/credits/overflow`, { body: { enabled }, signal: o?.signal, resourceForbidden: true }),
		getPublicFreeCloud: (o) => requestJson("GET", "/public/free-cloud", { signal: o?.signal }),
		getPublicPlans: (o) => requestJson("GET", "/public/plans", { signal: o?.signal }),
		createBillingCheckout: (orgId, plan, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/billing/checkout`, {
				// Monthly sends the plan alone, as every control plane accepts.
				body: o?.interval === "year" ? { plan, interval: "year" } : { plan },
				signal: o?.signal,
			}),
		createBillingPortal: (orgId, flow, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/billing/portal`, { body: flow ? { flow } : {}, signal: o?.signal }),
		getDailyBillingUsage: (orgId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/billing/usage/daily?${new URLSearchParams({ days: String(query.days), timeZone: query.timeZone })}`, { signal: o?.signal }),
		resetBillingUsage: (orgId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/billing/usage/reset`, { body: {}, signal: o?.signal }),
		touchSessionPresence: (orgId, sessionId, o) =>
			requestVoid("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/presence`, { signal: o?.signal }),
		// A 403 here is the role's refusal (ORG_ADMIN_REQUIRED) or the provider's
		// (provider_forbidden), not a stale org, so it does not re-resolve the org.
		putOrgSandboxProvider: (orgId, defaultProvider, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}/sandbox-provider`, { body: { defaultProvider }, signal: o?.signal, resourceForbidden: true }),
		putOrgDefaultComputeConnection: (orgId, computeConnectionId, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}/sandbox-provider`, { body: { defaultProvider: "byo", computeConnectionId }, signal: o?.signal, resourceForbidden: true }),
		getDataRetention: (o) => requestJson("GET", "/me/data-retention", { signal: o?.signal }),
		putDataRetention: (body, o) => requestJson("PUT", "/me/data-retention", { body, signal: o?.signal }),
		putDefaultInterface: (body, o) => requestJson("PUT", "/me/default-interface", { body, signal: o?.signal }),
		putOrgCoderConfig: (orgId, body, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}/coder-config`, { body, signal: o?.signal }),
		deleteOrgCoderConfig: (orgId, o) =>
			requestVoid("DELETE", `/orgs/${seg(orgId)}/coder-config`, { signal: o?.signal }),
		// A 403 on a compute route is the role's refusal (ORG_ADMIN_REQUIRED),
		// not a stale org, so it does not re-resolve the org.
		listComputeProviders: (orgId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/compute/providers`, { signal: o?.signal, resourceForbidden: true }),
		listComputeConnections: (orgId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/compute/connections`, { signal: o?.signal, resourceForbidden: true }),
		createComputeConnection: (orgId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/compute/connections`, { body, signal: o?.signal, resourceForbidden: true }),
		updateComputeConnection: (orgId, connectionId, body, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/compute/connections/${seg(connectionId)}`, { body, signal: o?.signal, resourceForbidden: true }),
		deleteComputeConnection: (orgId, connectionId, o) =>
			requestVoid("DELETE", `/orgs/${seg(orgId)}/compute/connections/${seg(connectionId)}`, {
				query: o?.force ? { force: "true" } : undefined, signal: o?.signal, resourceForbidden: true,
			}),
		validateComputeConnection: (orgId, connectionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/compute/connections/${seg(connectionId)}/validate`, { signal: o?.signal, resourceForbidden: true }),
		prepareComputeConnection: (orgId, connectionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/compute/connections/${seg(connectionId)}/prepare`, { signal: o?.signal, resourceForbidden: true }),
		listSessionChildren: (orgId, sessionId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/children`, {
				query: { limit: query?.limit, cursor: query?.cursor },
				signal: o?.signal,
			}),
		listSessionPullRequests: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/pull-requests`, {
				signal: o?.signal,
			}),
		getPullRequestDetails: (orgId, sessionId, number, prUrl, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/pull-requests/${number}/details`, { query: { prUrl }, signal: o?.signal }),
		postPullRequestComment: (orgId, sessionId, number, input, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/pull-requests/${number}/comments`, { body: input, resourceForbidden: true, signal: o?.signal }),
		resolvePullRequestThread: (orgId, sessionId, number, threadId, prUrl, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/pull-requests/${number}/threads/${seg(threadId)}/resolve`, { body: { prUrl }, resourceForbidden: true, signal: o?.signal }),
		changePullRequestState: (orgId, sessionId, number, input, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/pull-requests/${number}/state`, { body: input, resourceForbidden: true, signal: o?.signal }),
		mergeSessionPullRequest: (orgId, sessionId, number, input, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/pull-requests/${number}/merge`, { body: input, resourceForbidden: true, signal: o?.signal }),
		requestPullRequestMerge: (orgId, sessionId, number, prUrl, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/pull-requests/${seg(String(number))}/merge-requests`, {
				body: { prUrl }, signal: o?.signal,
			}),
		listProjectMergeRequests: (orgId, projectId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/merge-requests`, { signal: o?.signal }),
		approveMergeRequest: (orgId, requestId, expectedHeadSha, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/merge-requests/${seg(requestId)}/approve`, { body: { expectedHeadSha }, signal: o?.signal }),
		rejectMergeRequest: (orgId, requestId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/merge-requests/${seg(requestId)}/reject`, { signal: o?.signal }),
		mergePullRequest: (orgId, sessionId, number, prUrl, expectedHeadSha, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/pull-requests/${seg(String(number))}/merge`, {
				body: { prUrl, expectedHeadSha }, signal: o?.signal,
			}),
		getSessionReviewState: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/reviews`, { signal: o?.signal }),
		triggerSessionReviews: (orgId, sessionId, request, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/reviews/trigger`, { body: request, signal: o?.signal }),
		cancelSessionReviews: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/reviews/cancel`, { signal: o?.signal }),
		deleteSession: (orgId, sessionId, o) =>
			requestJson("DELETE", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}`, {
				query: { deleteArtifacts: o?.deleteArtifacts ? "true" : undefined, moveId: o?.moveId },
				signal: o?.signal,
			}),
		resumeSession: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/resume`, {
				signal: o?.signal,
			}),
		setSessionPausedAutoResume: (orgId, sessionId, enabled, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/paused-auto-resume`, {
				body: { enabled },
				signal: o?.signal,
			}),
		requestWorkspaceCheckout: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/workspace/checkout`, {
				signal: o?.signal,
			}),
		getWorkspaceDiff: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/workspace/diff`, {
				signal: o?.signal,
			}),
		readWorkspaceDiffFile: (orgId, sessionId, path, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/workspace/file/diff`, {
				query: { path },
				signal: o?.signal,
			}),
		getWorkspaceReviewTree: (orgId, sessionId, path, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/workspace/tree`, {
				query: { path }, signal: o?.signal,
			}),
		searchWorkspaceReview: (orgId, sessionId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/workspace/search`, {
				query: { query: query.query, cursor: query.cursor, limit: query.limit, mode: query.mode }, signal: o?.signal,
			}),
		getWorkspaceReviewRevision: (orgId, sessionId, query, o) =>
			requestView("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/workspace/review/revision`, {
				query: { path: query.path, scope: query.scope, side: query.side }, signal: o?.signal,
			}),
		resolveFileReference: (orgId, sessionId, body, o) =>
			requestView("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/conversation/file-references/resolve`, {
				body, signal: o?.signal,
			}),
		restoreSession: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/restore`, {
				signal: o?.signal,
			}),
		getSessionForkOptions: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/fork-options`, { signal: o?.signal }),
		forkSession: (orgId, sessionId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/forks`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		retrySessionStartup: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/startup-retry`, {
				signal: o?.signal,
			}),

		sendSessionMessage: (orgId, sessionId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/messages${o?.quotesOthers ? "?quotesOthers=true" : ""}`, {
				body,
				headers: userTimezoneHeaders(),
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		sendSessionReviewToWorker: (orgId, sessionId, reviewRunId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/reviews/${seg(reviewRunId)}/send`, {
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		listChatModels: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/chat-models`, { signal: o?.signal }),
		listChatSkills: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/chat-skills`, { signal: o?.signal }),
		listPersonalSkills: (o) => requestJson("GET", "/me/skills", { signal: o?.signal }),
		deletePersonalSkill: (folder, only, o) =>
			requestVoid("DELETE", `/me/skills/${seg(folder)}`, { query: { source: only?.source, device: only?.device }, signal: o?.signal }),
		putPersonalSkillSettings: (body, o) => requestJson("PUT", "/me/skill-settings", { body, signal: o?.signal }),
		suggestChatPrompt: (orgId, sessionId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/chat/prompt-suggestion`, { body, signal: o?.signal }),
		listReviewChatEvents: (orgId, sessionId, reviewRunId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/reviews/${seg(reviewRunId)}/chat-events`, {
				query: { after: query?.after, limit: query?.limit },
				signal: o?.signal,
			}),
		sendReviewChatMessage: (orgId, sessionId, reviewRunId, text, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/reviews/${seg(reviewRunId)}/chat/messages`, {
				body: { text },
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		interruptReviewChat: (orgId, sessionId, reviewRunId, o) =>
			requestVoid("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/reviews/${seg(reviewRunId)}/chat/interrupt`, { signal: o?.signal }),
		listSideChats: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/side-chats`, { signal: o?.signal }),
		listSubagents: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/subagents`, { signal: o?.signal }),
		createSideChat: (orgId, sessionId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/side-chats`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		updateSideChat: (orgId, sessionId, sideChatId, body, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/side-chats/${seg(sideChatId)}`, { body, signal: o?.signal }),
		closeSideChat: (orgId, sessionId, sideChatId, o) =>
			requestVoid("DELETE", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/side-chats/${seg(sideChatId)}`, { signal: o?.signal }),
		listSideChatEvents: (orgId, sessionId, sideChatId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/side-chats/${seg(sideChatId)}/events`, {
				query: { after: query?.after, limit: query?.limit },
				signal: o?.signal,
			}),
		sendSideChatMessage: (orgId, sessionId, sideChatId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/side-chats/${seg(sideChatId)}/messages`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		interruptSideChat: (orgId, sessionId, sideChatId, o) =>
			requestVoid("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/side-chats/${seg(sideChatId)}/interrupt`, { signal: o?.signal }),
		cancelSideChatTurn: (orgId, sessionId, sideChatId, turnId, o) =>
			requestVoid("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/side-chats/${seg(sideChatId)}/turns/${seg(turnId)}/cancel`, { signal: o?.signal }),
		decideSideChatApproval: (orgId, sessionId, sideChatId, requestId, decisionId, o) =>
			requestVoid("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/side-chats/${seg(sideChatId)}/approvals/${seg(requestId)}/decide`, { body: { decisionId }, signal: o?.signal }),
		resolveSideChatInput: (orgId, sessionId, sideChatId, requestId, answer, o) =>
			requestVoid("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/side-chats/${seg(sideChatId)}/inputs/${seg(requestId)}/resolve`, { body: answer, signal: o?.signal }),
		cancelTurn: (orgId, sessionId, turnId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/turns/${seg(turnId)}/cancel`, {
				signal: o?.signal,
			}),
		steerTurn: (orgId, sessionId, turnId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/turns/${seg(turnId)}/steer`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		editQueuedMessage: (orgId, sessionId, turnId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/turns/${seg(turnId)}/edit`, {
				body,
				signal: o?.signal,
			}),
		steerQueuedMessage: (orgId, sessionId, turnId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/turns/${seg(turnId)}/steer-queued`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		retryTurn: (orgId, sessionId, turnId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/turns/${seg(turnId)}/retry`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		rerunEditedMessage: (orgId, sessionId, turnId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/turns/${seg(turnId)}/rerun`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		getChatBranches: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/chat-branches`, { signal: o?.signal }),
		activateChatBranch: (orgId, sessionId, branchId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/chat-branches/${seg(branchId)}/activate`, { signal: o?.signal }),
		compactChat: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/compact`, { signal: o?.signal }),
		deleteQueuedMessage: (orgId, sessionId, turnId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/turns/${seg(turnId)}/delete`, {
				signal: o?.signal,
			}),
		decideChatApproval: (orgId, sessionId, requestId, decisionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/approvals/${seg(requestId)}/decide`, {
				body: { decisionId }, signal: o?.signal,
			}),
		resolveChatInput: (orgId, sessionId, requestId, answer, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/inputs/${seg(requestId)}/resolve`, {
				body: answer, resourceForbidden: true, signal: o?.signal,
			}),
		acquireComposer: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/composer/acquire`, { signal: o?.signal }),
		renewComposer: (orgId, sessionId, epoch, typing, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/composer/renew`, { body: { epoch, typing }, signal: o?.signal }),
		releaseComposer: (orgId, sessionId, epoch, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/composer/release`, { body: { epoch }, signal: o?.signal }),
		requestComposerTurn: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/composer/queue`, { signal: o?.signal }),
		leaveComposerQueue: (orgId, sessionId, o) =>
			requestJson("DELETE", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/composer/queue`, { signal: o?.signal }),
		takeOverComposer: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/composer/takeover`, { signal: o?.signal }),
		setSessionChatSettings: (orgId, sessionId, settings, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/chat-settings`, { body: settings, signal: o?.signal }),
		listSessionParticipants: (orgId, sessionIds, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/session-participants`, { query: { sessionId: sessionIds }, signal: o?.signal }),
		publishComposerDraft: (orgId, sessionId, epoch, text, cursor, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/composer/draft`, { body: { epoch, text, cursor }, signal: o?.signal }),
		publishSessionDraft: (orgId, sessionId, draft, o) =>
			requestVoid("PUT", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/draft`, { body: draft, resourceForbidden: true, signal: o?.signal }),
		readSessionDraft: (orgId, sessionId, userId, after, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/drafts/${seg(userId)}`, { query: after === undefined ? undefined : { after }, resourceForbidden: true, signal: o?.signal }),
		publishSessionSelection: (orgId, sessionId, selection, o) =>
			requestVoid("PUT", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/selection`, { body: selection ? { selection } : {}, resourceForbidden: true, signal: o?.signal }),
		askToWrite: (orgId, sessionId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/write-requests`, { resourceForbidden: true, signal: o?.signal }),
		decideWriteRequest: (orgId, requestId, decision, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/write-requests/${seg(requestId)}/${decision}`, { resourceForbidden: true, signal: o?.signal }),
		stopBackgroundTask: (orgId, sessionId, taskId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/background-tasks/${seg(taskId)}/stop`, { resourceForbidden: true, signal: o?.signal }),
		createShareLink: (orgId, projectId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/shares`, { body, signal: o?.signal }),
		listShareLinks: (orgId, projectId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/shares`, { signal: o?.signal }),
		revokeShareLink: async (orgId, projectId, linkId, o) => {
			const response = await send("POST", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/shares/${seg(linkId)}/revoke`, {
				...(o?.removeJoined ? { body: { removeJoined: true } } : {}),
				signal: o?.signal,
			});
			const text = response.status === 204 ? "" : await response.text();
			if (text.trim() === "") return {};
			try {
				const body = JSON.parse(text) as { removedGrants?: unknown } | null;
				return typeof body?.removedGrants === "number" ? { removedGrants: body.removedGrants } : {};
			} catch {
				return {};
			}
		},
		redeemShareLink: (orgId, token, o) =>
			requestJson("POST", "/share-links/redeem", { body: { orgId, token }, signal: o?.signal }),
		redeemShareLinkCode: (code, o) =>
			requestJson("POST", "/share-links/redeem", { body: { code }, signal: o?.signal }),
		listSharedProjects: (o) =>
			requestJson("GET", "/shared/projects", { signal: o?.signal }),
		listSharedProjectSessions: (orgId, projectId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/shared/projects/${seg(projectId)}/sessions`, { signal: o?.signal }),
		leaveSharedProject: (orgId, projectId, o) =>
			requestVoid("POST", `/orgs/${seg(orgId)}/shared/projects/${seg(projectId)}/leave`, { signal: o?.signal }),
		leaveSharedSession: (orgId, sessionId, o) =>
			requestVoid("POST", `/orgs/${seg(orgId)}/shared/sessions/${seg(sessionId)}/leave`, { signal: o?.signal }),
		listTeams: (orgId, o) => requestJson("GET", `/orgs/${seg(orgId)}/teams`, { signal: o?.signal }),
		createTeam: (orgId, body, o) => requestJson("POST", `/orgs/${seg(orgId)}/teams`, { body, signal: o?.signal }),
		getTeam: (orgId, teamId, o) => requestJson("GET", `/orgs/${seg(orgId)}/teams/${seg(teamId)}`, { signal: o?.signal }),
		renameTeam: (orgId, teamId, name, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/teams/${seg(teamId)}`, { body: { name }, signal: o?.signal }),
		deleteTeam: (orgId, teamId, o) => requestVoid("DELETE", `/orgs/${seg(orgId)}/teams/${seg(teamId)}`, { signal: o?.signal }),
		teamImpact: (orgId, teamId, o) => requestJson("GET", `/orgs/${seg(orgId)}/teams/${seg(teamId)}/impact`, { signal: o?.signal }),
		addTeamMembers: (orgId, teamId, members, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/teams/${seg(teamId)}/members`, { body: { members }, signal: o?.signal }),
		updateTeamMember: (orgId, teamId, memberId, role, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/teams/${seg(teamId)}/members/${seg(memberId)}`, { body: { role }, signal: o?.signal }),
		removeTeamMember: (orgId, teamId, memberId, o) =>
			requestVoid("DELETE", `/orgs/${seg(orgId)}/teams/${seg(teamId)}/members/${seg(memberId)}`, { signal: o?.signal }),
		teamMemberImpact: (orgId, teamId, memberId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/teams/${seg(teamId)}/members/${seg(memberId)}/impact`, { signal: o?.signal }),
		reinviteTeamMember: (orgId, teamId, memberId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/teams/${seg(teamId)}/members/${seg(memberId)}/reinvite`, { signal: o?.signal, resourceForbidden: true }),
		listMyTeams: (o) => requestJson("GET", "/teams", { signal: o?.signal }),
		getMyTeam: (teamId, o) => requestJson("GET", `/teams/${seg(teamId)}`, { signal: o?.signal }),
		leaveTeam: (teamId, o) => requestVoid("POST", `/teams/${seg(teamId)}/leave`, { signal: o?.signal }),
		leaveTeamImpact: (teamId, o) => requestJson("GET", `/teams/${seg(teamId)}/leave-impact`, { signal: o?.signal }),
		listShareCandidates: (orgId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/share-candidates`, { query: { q: query }, signal: o?.signal }),
		createShareGrants: (orgId, projectId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/shares/direct`, { body, signal: o?.signal }),
		getShareAccess: (orgId, projectId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/shares/access`, {
				query: { sessionId: sessionId || undefined }, signal: o?.signal,
			}),
		getTeamShareAccess: (orgId, projectId, sessionId, teamId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/shares/access/teams/${seg(teamId)}`, {
				query: { sessionId: sessionId || undefined }, signal: o?.signal,
			}),
		updateShareEntry: (orgId, projectId, grantId, body, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/shares/access/${seg(grantId)}`, { body, signal: o?.signal }),
		revokeShareGrant: (orgId, projectId, grantId, o) =>
			requestVoid("POST", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/shares/grants/${seg(grantId)}/revoke`, { signal: o?.signal }),
		listChatEvents: (orgId, sessionId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/chat-events`, {
				query: { after: query?.after, limit: query?.limit, types: query?.types?.length ? query.types.join(",") : undefined, before: query?.before, since: query?.since },
				signal: o?.signal,
			}),
		subscribeSessionEvents,
		listNotifications: (orgId, query, o) => requestJson("GET", `/orgs/${seg(orgId)}/notifications`, { query: { status: query?.status, limit: query?.limit, cursor: query?.cursor }, signal: o?.signal }),
		listNotificationEvents: (orgId, after, o) => requestJson("GET", `/orgs/${seg(orgId)}/notification-events`, { query: { after }, signal: o?.signal }),
		markNotificationsRead: (orgId, notificationIds, o) => notificationIds === undefined || notificationIds.length === 0
			? requestJson("POST", `/orgs/${seg(orgId)}/notifications/read-all`, { signal: o?.signal })
			: Promise.all(notificationIds.map((id) => requestJson<{ updated: number }>("PATCH", `/orgs/${seg(orgId)}/notifications/${seg(id)}`, { body: { status: "read" }, signal: o?.signal }))).then((rows) => ({ updated: rows.reduce((total, row) => total + row.updated, 0) })),
		subscribeNotificationEvents,
		listMyNotifications: (query, o) => requestJson("GET", "/me/notifications", { query: { status: query?.status, limit: query?.limit, cursor: query?.cursor }, signal: o?.signal }),
		changeMyNotificationState: (change, o) => requestJson("POST", "/me/notifications/state", { body: change, signal: o?.signal }),
		getMyNotificationPreferences: (o) => requestJson("GET", "/me/notification-preferences", { signal: o?.signal }),
		setMyNotificationPreferences: (change, o) => requestJson("PUT", "/me/notification-preferences", { body: change, signal: o?.signal }),
		listMentionCandidates: (orgId, sessionId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/mention-candidates`, { query: { q: query?.q, limit: query?.limit }, signal: o?.signal }),
		listSessionAsides: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/asides`, { signal: o?.signal }),
		getSessionAside: (orgId, sessionId, asideId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/asides/${seg(asideId)}`, { query: { cursor: query?.cursor, limit: query?.limit }, signal: o?.signal }),
		// A 403 on a comment (prompt_forbidden, not_author) is about it, not a stale organization.
		replyToSessionAside: (orgId, sessionId, asideId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/asides/${seg(asideId)}/replies`, { body, resourceForbidden: true, signal: o?.signal }),
		markSessionAsideRead: (orgId, sessionId, asideId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/asides/${seg(asideId)}/read`, { signal: o?.signal }),
		muteSessionAside: (orgId, sessionId, asideId, muted, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/asides/${seg(asideId)}/mute`, { body: { muted }, signal: o?.signal }),
		createSessionAside: (orgId, sessionId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/asides`, { body, signal: o?.signal }),
		resolveSessionAside: (orgId, sessionId, asideId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/asides/${seg(asideId)}/resolve`, { signal: o?.signal }),
		reopenSessionAside: (orgId, sessionId, asideId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/asides/${seg(asideId)}/reopen`, { signal: o?.signal }),
		editSessionAsideReply: (orgId, sessionId, asideId, replyId, body, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/asides/${seg(asideId)}/replies/${seg(replyId)}`, { body, resourceForbidden: true, signal: o?.signal }),
		deleteSessionAsideReply: (orgId, sessionId, asideId, replyId, o) =>
			requestVoid("DELETE", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/asides/${seg(asideId)}/replies/${seg(replyId)}`, { resourceForbidden: true, signal: o?.signal }),
		markSessionAsideUnread: (orgId, sessionId, asideId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/asides/${seg(asideId)}/unread`, { signal: o?.signal }),
		listMyCommentThreads: (query, o) =>
			requestJson("GET", "/me/comment-threads", {
				query: {
					...(query?.status ? { status: query.status } : {}),
					...(query?.unread ? { unread: "true" } : {}),
					...(query?.cursor ? { cursor: query.cursor } : {}),
					// An explicit 0 is sent (and refused), not read as no limit.
					limit: query?.limit,
				},
				signal: o?.signal,
			}),
		countMyUnreadCommentThreads: (o) => requestJson("GET", "/me/comment-threads/unread-count", { signal: o?.signal }),

		createTerminalTicket: (orgId, sessionId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/terminal-ticket`, {
				body,
				signal: o?.signal,
			}),

		listUserProviderConnections: (o) => requestJson("GET", "/me/providers", { signal: o?.signal }),
		listUserAgentModels: (orgId, agent, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/providers/${seg(agent)}/models`, { signal: o?.signal }),
		putUserAgentConnection: (agent, body, o) =>
			requestJson("PUT", `/me/providers/${seg(agent)}`, { body, signal: o?.signal }),
		deleteUserAgentConnection: (agent, o) => requestVoid("DELETE", `/me/providers/${seg(agent)}`, { signal: o?.signal }),
		listAgentAccounts: (o) => requestJson("GET", "/me/agent-accounts", { signal: o?.signal }),
		getAgentAccountTokenUsage: (query, o) =>
			requestJson("GET", "/me/agent-accounts/token-usage", { query: { since: query.since, until: query.until }, signal: o?.signal }),
		listTokenUsageHours: (query, o) =>
			requestJson("GET", "/me/token-usage/hours", { query: { since: query.since, until: query.until }, signal: o?.signal }),
		listAgentAccountLimits: (query, o) =>
			requestJson("GET", "/me/agent-accounts/limits", { query: query?.refresh ? { refresh: "true" } : undefined, signal: o?.signal }),
		addAgentAccount: (body, o) => requestJson("POST", "/me/agent-accounts", { body, signal: o?.signal }),
		updateAgentAccount: (accountId, change, o) =>
			requestJson("PATCH", `/me/agent-accounts/${seg(accountId)}`, { body: change, signal: o?.signal }),
		removeAgentAccount: (accountId, o) => requestVoid("DELETE", `/me/agent-accounts/${seg(accountId)}`, { signal: o?.signal }),
		makeAgentAccountDefault: (accountId, o) =>
			requestJson("POST", `/me/agent-accounts/${seg(accountId)}/default`, { signal: o?.signal }),
		replaceAgentAccountCredential: (accountId, body, o) =>
			requestJson("PUT", `/me/agent-accounts/${seg(accountId)}/credential`, { body, signal: o?.signal }),
		getSessionAgentAccount: (orgId, sessionId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/agent-account`, { signal: o?.signal }),
		switchSessionAgentAccount: (orgId, sessionId, body, o) =>
			requestJson("PUT", `/orgs/${seg(orgId)}/sessions/${seg(sessionId)}/agent-account`, { body, signal: o?.signal }),
		deleteGitHubPAT: (o) => requestVoid("DELETE", "/me/github-pat", { signal: o?.signal }),
		listGitHubRepos: (o) => requestJson("GET", "/me/github/repos", { signal: o?.signal }),

		startGitHubInstallation: (orgId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/github/installations/start`, { signal: o?.signal }),
		getGitHubUser: (o) => requestJson("GET", "/github/user", { signal: o?.signal }),
		listGitHubInstallations: (orgId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/github/installations`, { signal: o?.signal }),
		syncGitHubInstallation: (orgId, installationId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/github/installations/${seg(installationId)}/sync`, {
				signal: o?.signal,
			}),
		listGitHubRepositories: (orgId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/github/repositories`, {
				query: { limit: query?.limit, cursor: query?.cursor },
				signal: o?.signal,
			}),
		createGitHubProject: (orgId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/github/projects`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		createGitHubRepository: (orgId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/github/repositories`, {
				// The control plane refuses a description over its limit.
				body: body.description === undefined ? body : { ...body, description: [...body.description].slice(0, MAX_GITHUB_REPOSITORY_DESCRIPTION).join("") },
				signal: o?.signal,
			}),
		createStandaloneProject: (orgId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/projects/standalone`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		createStandaloneAgent: (orgId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/standalone-agents`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		createOrchestrator: (orgId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/orchestrators`, {
				body,
				signal: o?.signal,
				idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
			}),
		setOrchestratorIdentity: (orgId, projectId, body, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/identity`, { body, signal: o?.signal }),
		setOrchestratorMode: (orgId, projectId, mode, o) =>
			requestJson("PATCH", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/orchestrator-mode`, { body: { mode }, signal: o?.signal, resourceForbidden: true }),
		listProjectRoutines: (orgId, projectId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/routines`, { signal: o?.signal }),
		pauseProjectRoutine: (orgId, projectId, routineId, paused, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/routines/${seg(routineId)}/pause`, { body: { paused }, signal: o?.signal }),
		listNeedsYou: (orgId, projectId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/needs-you`, { signal: o?.signal }),
		listProjectFollowUps: (orgId, projectId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/follow-ups`, { signal: o?.signal }),
		cancelProjectFollowUp: (orgId, projectId, followUpId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/follow-ups/${seg(followUpId)}/cancel`, { signal: o?.signal }),
		listProjectRepositories: (orgId, projectId, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/repos`, { signal: o?.signal }),
		addProjectRepository: (orgId, projectId, githubRepositoryId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/repos`, { body: { githubRepositoryId }, signal: o?.signal }),
		listRepositoryRequests: (orgId, projectId, query, o) =>
			requestJson("GET", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/repository-requests`, { query: { status: query?.status, sessionId: query?.sessionId }, signal: o?.signal }),
		approveRepositoryRequest: (orgId, requestId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/repository-requests/${seg(requestId)}/approve`, { signal: o?.signal }),
		declineRepositoryRequest: (orgId, requestId, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/repository-requests/${seg(requestId)}/decline`, { signal: o?.signal }),
		removeProjectRepository: (orgId, projectId, name, o) =>
			requestJson("DELETE", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/repos/${seg(name)}`, { signal: o?.signal }),
		ensureChatOrchestrator: (orgId, projectId, body, o) =>
			requestJson("POST", `/orgs/${seg(orgId)}/projects/${seg(projectId)}/orchestrator/ensure-chat`, { body: body ?? {}, signal: o?.signal }),
	};
}

function secretsPath(scope: CloudCpSecretScope): string {
	return scope === "me" ? "/me/secrets" : `/projects/${encodeURIComponent(scope.projectId)}/secrets`;
}

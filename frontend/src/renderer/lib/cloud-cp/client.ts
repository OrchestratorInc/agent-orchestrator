// Typed client for the cloud control plane's renderer-facing v0 surface
// (`/api/cloud/v1/*`). The transport is injected — `getToken` supplies the
// WorkOS bearer token and `fetchImpl` can be `window.fetch` today or an
// Electron-main-proxied fetch later — so this module never imports Electron
// APIs. Every call attaches `Authorization: Bearer <token>`; a 401 (or a
// missing token) surfaces as `CloudCpAuthError`, any other non-2xx as
// `CloudCpError` carrying the status and the control plane's envelope fields.
// No retries in v0: callers own retry policy.

import { CloudCpError } from "./errors";
import type { CloudCpCreditLedger, CloudCpSideChat, CloudCpSideChatEventPage, CloudCpSideChatEvent, CloudCpSideChatMessageRequest, CloudCpSideChatTurn, CloudCpArtifactShareView, CloudCpArtifactComment, CloudCpArtifactCommentEditRequest, CloudCpArtifactCommentsResult, CloudCpArtifactCommentThread, CloudCpArtifactCommentThreadStatus, CloudCpArtifactReplyRequest, CloudCpArtifactThreadCreateRequest, CloudCpSharedArtifact, CloudCpOffering, CloudCpAgentProvider, CloudCpAddAgentAccountRequest, CloudCpUpdateAgentAccountRequest, CloudCpAgentAccountResponse, CloudCpAgentAccountsResponse, CloudCpAgentAccountTokenUsageResponse, CloudCpTokenUsageHoursResponse, CloudCpAgentAccountLimitsResponse, CloudCpSessionAgentAccount, CloudCpSwitchSessionAgentAccountRequest, CloudCpCancelTurnResponse, CloudCpChatEventsQuery, CloudCpChatEventsResponse, CloudCpPromptSuggestionRequest, CloudCpPromptSuggestionResponse, CloudCpChatModelsResponse, CloudCpChatSkillsResponse, CloudCpPersonalSkillLibrary, CloudCpCoderTemplateParametersResponse, CloudCpCoderTemplatesResponse, CloudCpComputeConnection, CloudCpComputeProvider, CloudCpCreateComputeConnectionRequest, CloudCpUpdateComputeConnectionRequest, CloudCpClientEvent, CloudCpCreateOrganizationRequest, CloudCpCreateOrganizationResponse, CloudCpCreateGitHubProjectRequest, CloudCpCreateGitHubRepositoryRequest, CloudCpCreateGitHubRepositoryResponse, CloudCpCreateStandaloneProjectRequest, CloudCpCreateOrchestratorRequest, CloudCpSetOrchestratorIdentityRequest, CloudCpProjectRepository, CloudCpProjectRepositoryChange, CloudCpEnsureChatRequest, CloudCpEnsureChatResult, CloudCpCreateStandaloneAgentRequest, CloudCpProjectListQuery, CloudCpStandaloneAgentResponse, CloudCpCreateProjectRequest, CloudCpCreateSessionRequest, CloudCpInvitationsResponse, CloudCpListQuery, CloudCpListSessionsQuery, CloudCpMeResponse, CloudCpNotificationEventsResponse, CloudCpNotificationListQuery, CloudCpNotificationListResponse, CloudCpOrgCoderConfigResponse, CloudCpDataRetention, CloudCpDataRetentionChange, CloudCpPutDataRetentionRequest, CloudCpPutDefaultInterfaceRequest, CloudCpOrgMembersResponse, CloudCpBillingInterval, CloudCpBillingLinkResponse, CloudCpBillingSummary, CloudCpDailyBillingUsage, CloudCpPublicFreeCloud, CloudCpPublicPlans, CloudCpPutOrgCoderConfigRequest, CloudCpProjectDeletedResponse, CloudCpProjectListResponse, CloudCpProjectResponse, CloudCpSessionPullRequestsResponse, CloudCpSessionReviewState, CloudCpProjectSettingsRequest, CloudCpProjectEnvironment, CloudCpProjectIntakeStatus, CloudCpAutomation, CloudCpAutomationList, CloudCpAutomationRun, CloudCpAutomationRunList, CloudCpCreateAutomationRequest, CloudCpUpdateAutomationRequest, CloudCpServiceKeyList, CloudCpSetServiceKeyComputersInput, CloudCpCreateServiceKeyRequest, CloudCpCreatedServiceKey, CloudCpCreateCustomModelConnectionRequest, CloudCpCustomModelConnectionList, CloudCpCustomModelConnectionResponse, CloudCpUpdateCustomModelConnectionRequest, CloudCpVerifyCustomModelRequest, CloudCpVerifyCustomModelResponse, CloudCpProviderConnectionResponse, CloudCpProviderConnectionsResponse, CloudCpGitHubReposResponse, CloudCpStartGitHubInstallationResponse, CloudCpGitHubInstallationsResponse, CloudCpSyncGitHubInstallationResponse, CloudCpGitHubUserConnection, CloudCpGitHubRepositoriesPage, CloudCpPutAgentConnectionRequest, CloudCpSendMessageRequest, CloudCpSteerTurnRequest, CloudCpMentionCandidates, CloudCpMentionCandidatesQuery, CloudCpAside, CloudCpAsideListResponse, CloudCpAsideCreateRequest, CloudCpAsideReply, CloudCpAsideReplyRequest, CloudCpAsideSentMessage, CloudCpMentionToken, CloudCpAsideThread, CloudCpAsideThreadQuery, CloudCpCommentThreadPage, CloudCpCommentThreadQuery, CloudCpMyNotificationStateChange, CloudCpNotificationPreferences, CloudCpSendMessageResponse, CloudCpSteerTurnResponse, CloudCpEditQueuedMessageRequest, CloudCpEditQueuedMessageResponse, CloudCpChatBranches, CloudCpRerunEditedMessageResponse, CloudCpComposerAnswer, CloudCpSessionChatSettings, CloudCpSharedSessionParticipants, CloudCpMergeRequest, CloudCpPullRequestDetails, CloudCpCreateShareLinkRequest, CloudCpShareLink, CloudCpSharedProject, CloudCpCreateShareGrantsRequest, CloudCpShareAccess, CloudCpShareCandidate, CloudCpShareEntry, CloudCpShareRole, CloudCpTeam, CloudCpTeamDetail, CloudCpTeamImpact, CloudCpTeamMemberAccess, CloudCpTeamMemberInput, CloudCpSession, CloudCpSessionChildrenResponse, CloudCpHarnessInspectResponse, CloudCpHarnessStatus, CloudCpHarnessVersion, CloudCpHarnessVersionsResponse, CloudCpSessionDeletedResponse, CloudCpSessionListResponse, CloudCpResumeSessionResponse, CloudCpRestoreSessionResponse, CloudCpForkSessionResponse, CloudCpSessionForkOptions, CloudCpRetrySessionStartupResponse, CloudCpSessionResponse, CloudCpSessionPinResponse, CloudCpSessionAgentUsageLimitResponse, CloudCpArtifactAccessResponse, CloudCpRenderAccessResponse, CloudCpArtifactVersion, CloudCpArtifactVersionSummary, CloudCpChatSearchResponse, CloudCpSaveArtifactRequest, CloudCpSessionArtifact, CloudCpAcknowledgeInterfaceTransitionNoticeResponse, CloudCpCancelInterfaceTransitionResponse, CloudCpInterfaceTransitionStatusResponse, CloudCpStartInterfaceTransitionRequest, CloudCpStartInterfaceTransitionResponse, CloudCpWorkspaceDiff, CloudCpWorkspaceDiffFileDetail, CloudCpWorkspaceReviewDiffsRequest, CloudCpWorkspaceReviewDiffsResponse, CloudCpWorkspaceReviewFileQuery, CloudCpWorkspaceReviewFileResponse, CloudCpWorkspaceReviewResponse, CloudCpWorkspaceReviewRevisionQuery, CloudCpWorkspaceReviewRevisionResponse, CloudCpWorkspaceReviewSearchQuery, CloudCpWorkspaceReviewSearchResponse, CloudCpWorkspaceReviewTreeResponse, CloudCpWorkspaceReviewWriteRequest, CloudCpWorkspaceReviewWriteResponse, CloudCpWorkspaceBranchesResponse, CloudCpWorkspaceHistoryQuery, CloudCpWorkspaceHistoryResponse, CloudCpWorkspaceCommitSelectionRequest, CloudCpWorkspaceCommitSelectionResponse, CloudCpFileReferenceResolveRequest, CloudCpFileReferenceResolution, CloudCpTerminalTicketRequest, CloudCpTerminalTicketResponse, CloudCpUpdateProjectRequest, CloudCpUpdateSessionPreferencesRequest, CloudCpMovePreviewResponse, CloudCpMoveExportResult } from "./types";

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

/**
 * Options for a session workspace call (/sessions/{id}/workspace/*). In a
 * multi-repository session, `repository` is the folder name of one of the
 * session's additional repositories (from the review summary's
 * `repositories`); absent means the main repository.
 */
export interface CloudCpWorkspaceRequestOptions extends CloudCpRequestOptions {
	repository?: string;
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
	getProjectIntakeStatus(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<CloudCpProjectIntakeStatus>;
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
	previewSessionMove(orgId: string, sessionId: string, options?: CloudCpRequestOptions): Promise<CloudCpMovePreviewResponse>;
	/**
	 * Stops the session's agent, commits its uncommitted work and pushes its
	 * branch, for an AO daemon's move/import. An export still running after
	 * about 50 s answers running, with its moveId; moveId waits on that export.
	 */
	exportSessionMove(orgId: string, sessionId: string, options?: CloudCpRequestOptions & { moveId?: string }): Promise<CloudCpMoveExportResult>;
	/** Waits on an export exportSessionMove started and answers as it does. */
	getSessionMoveExport(orgId: string, sessionId: string, moveId: string, options?: CloudCpRequestOptions): Promise<CloudCpMoveExportResult>;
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
	getWorkspaceReview(orgId: string, sessionId: string, options?: CloudCpWorkspaceRequestOptions): Promise<CloudCpWorkspaceReviewResponse>;
	getWorkspaceReviewTree(orgId: string, sessionId: string, path?: string, options?: CloudCpWorkspaceRequestOptions): Promise<CloudCpWorkspaceReviewTreeResponse>;
	searchWorkspaceReview(orgId: string, sessionId: string, query: CloudCpWorkspaceReviewSearchQuery, options?: CloudCpWorkspaceRequestOptions): Promise<CloudCpWorkspaceReviewSearchResponse>;
	getWorkspaceReviewFile(orgId: string, sessionId: string, query: CloudCpWorkspaceReviewFileQuery, options?: CloudCpWorkspaceRequestOptions): Promise<CloudCpWorkspaceReviewFileResponse>;
	getWorkspaceReviewDiffs(orgId: string, sessionId: string, body: CloudCpWorkspaceReviewDiffsRequest, options?: CloudCpWorkspaceRequestOptions): Promise<CloudCpWorkspaceReviewDiffsResponse>;
	getWorkspaceReviewRevision(orgId: string, sessionId: string, query: CloudCpWorkspaceReviewRevisionQuery, options?: CloudCpWorkspaceRequestOptions): Promise<CloudCpWorkspaceReviewRevisionResponse>;
	updateWorkspaceReviewFile(orgId: string, sessionId: string, body: CloudCpWorkspaceReviewWriteRequest, options?: CloudCpWorkspaceRequestOptions): Promise<CloudCpWorkspaceReviewWriteResponse>;
	/** The branches and PRs a review can show instead of the worktree. 501 `WORKSPACE_VIEW_UNSUPPORTED` from a worker that predates views. */
	getWorkspaceBranches(orgId: string, sessionId: string, options?: CloudCpWorkspaceRequestOptions): Promise<CloudCpWorkspaceBranchesResponse>;
	/** A branch's or PR's commits, newest first, with the tip and base later reads fence to. */
	getWorkspaceHistory(orgId: string, sessionId: string, query: CloudCpWorkspaceHistoryQuery, options?: CloudCpWorkspaceRequestOptions): Promise<CloudCpWorkspaceHistoryResponse>;
	/** The files picked commits of a view change together (none picked: the view's whole range). */
	getWorkspaceCommitSelection(orgId: string, sessionId: string, body: CloudCpWorkspaceCommitSelectionRequest, options?: CloudCpWorkspaceRequestOptions): Promise<CloudCpWorkspaceCommitSelectionResponse>;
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
		options?: CloudCpMutationOptions,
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
	createSideChat(orgId: string, sessionId: string, body: { label?: string }, options?: CloudCpMutationOptions): Promise<{ sideChat: CloudCpSideChat }>;
	updateSideChat(orgId: string, sessionId: string, sideChatId: string, body: { label?: string; model?: string; reasoningEffort?: string }, options?: CloudCpRequestOptions): Promise<{ sideChat: CloudCpSideChat }>;
	closeSideChat(orgId: string, sessionId: string, sideChatId: string, options?: CloudCpRequestOptions): Promise<void>;
	listSideChatEvents(orgId: string, sessionId: string, sideChatId: string, query?: CloudCpChatEventsQuery, options?: CloudCpRequestOptions): Promise<CloudCpSideChatEventPage>;
	sendSideChatMessage(orgId: string, sessionId: string, sideChatId: string, body: CloudCpSideChatMessageRequest, options?: CloudCpMutationOptions): Promise<{ turn: CloudCpSideChatTurn; event: CloudCpSideChatEvent }>;
	interruptSideChat(orgId: string, sessionId: string, sideChatId: string, options?: CloudCpRequestOptions): Promise<void>;
	cancelSideChatTurn(orgId: string, sessionId: string, sideChatId: string, turnId: string, options?: CloudCpRequestOptions): Promise<void>;
	decideSideChatApproval(orgId: string, sessionId: string, sideChatId: string, requestId: string, decisionId: string, options?: CloudCpRequestOptions): Promise<void>;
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
	 * Leaves a project shared with the caller as a whole: their own access
	 * (shared directly, or from a link they opened) ends, and a team's share
	 * stops reaching them while they stay in the team. Sessions also shared
	 * with them on their own stay. Leaving again is a no-op. A workspace
	 * member gets 409 share_leave_member; a control plane without the route
	 * answers 404.
	 */
	leaveSharedProject(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<void>;
	/** Leaves one session shared with the caller on its own, as {@link leaveSharedProject} does a project. */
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
	/** GET /orgs/{orgId}/projects/{projectId}/repos: every repository, its main one first. */
	listProjectRepositories(orgId: string, projectId: string, options?: CloudCpRequestOptions): Promise<{ repositories: CloudCpProjectRepository[] }>;
	/** POST /orgs/{orgId}/projects/{projectId}/repos: adds one repository the organization grants. */
	addProjectRepository(orgId: string, projectId: string, githubRepositoryId: string, options?: CloudCpRequestOptions): Promise<CloudCpProjectRepositoryChange>;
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

/** A Retry-After header (seconds, or an HTTP date) as milliseconds from `now`. */
export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
	const header = value?.trim();
	if (!header) return undefined;
	if (/^\d+$/.test(header)) return Number(header) * 1_000;
	const at = Date.parse(header);
	return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** The longest description the control plane takes for a new GitHub repository, in characters. */
export const MAX_GITHUB_REPOSITORY_DESCRIPTION = 350;

export function createCloudCpClient(_options?: CloudCpClientOptions): CloudCpClient {
	return new Proxy({} as CloudCpClient, {
		get: () => async () => { throw new Error("Online services are unavailable."); },
	});
}

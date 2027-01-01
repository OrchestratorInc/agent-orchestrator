import type { components } from "./schema.js";

type Schemas = components["schemas"];

export type ErrorEnvelope = Schemas["ErrorEnvelope"];
export type PageInfo = Schemas["PageInfo"];
export type AuthProvider = Schemas["AuthProvider"];
export type OrganizationRole = Schemas["OrganizationRole"];
export type CurrentUser = Schemas["CurrentUser"];
export type OrganizationMembership = Schemas["OrganizationMembership"];
export type CurrentAccount = Schemas["CurrentAccount"];
export type Offering = Schemas["Offering"];
/** offering.cloudSuggestions: when the desktop suggests Orchestrator Cloud; every field optional. */
export type OfferingCloudSuggestions = NonNullable<Offering["cloudSuggestions"]>;
/** offering.nudges: the desktop's in-app nudges; absent while the deployment has them off. */
export type OfferingNudges = NonNullable<Offering["nudges"]>;
/** The billing summary's nudgeSignals: limit days and the last cloud session. */
export type BillingNudgeSignals = NonNullable<Schemas["BillingSummary"]["nudgeSignals"]>;

export type AgentCapability = Schemas["AgentCapability"];
export type AgentInstallationState = Schemas["AgentInstallationState"];
export type AgentAuthenticationState = Schemas["AgentAuthenticationState"];
export type AgentOrganizationPolicy = Schemas["AgentOrganizationPolicy"];
export type AgentAvailability = Schemas["AgentAvailability"];
export type AgentProfile = Schemas["AgentProfile"];

export type Project = Schemas["Project"];
export type ProjectConfig = Schemas["ProjectConfig"];
export type ProjectCoderConfig = Schemas["ProjectCoderConfig"];
export type ProjectAgentConfig = Schemas["ProjectAgentConfig"];
export type ProjectRoleConfig = Schemas["ProjectRoleConfig"];
export type ProjectReviewer = Schemas["ProjectReviewer"];
export type ProjectSettingsInput = Schemas["ProjectSettingsInput"];
export type CreateProjectInput = Schemas["CreateProjectInput"];
export type UpdateProjectInput = Schemas["UpdateProjectInput"];
export type DeleteProjectResponse = Schemas["DeleteProjectResponse"];
export type ProjectPage = Schemas["ProjectPage"];
export type OrchestratorId = Schemas["OrchestratorId"];
export type OrchestratorIdentityView = Schemas["OrchestratorIdentityView"];
export type OrchestratorIdentity = Schemas["OrchestratorIdentity"];
export type CreateOrchestratorInput = Schemas["CreateOrchestratorInput"];
export type OrchestratorMode = Schemas["OrchestratorMode"];
export type ProjectRoutine = Schemas["ProjectRoutine"];
export type ProjectRoutineList = Schemas["ProjectRoutineList"];
export type ProjectFollowUp = Schemas["ProjectFollowUp"];
export type ProjectFollowUpList = Schemas["ProjectFollowUpList"];
export type NeedsYouItem = Schemas["NeedsYouItem"];
export type NeedsYouList = Schemas["NeedsYouList"];
export type SetOrchestratorIdentityInput = Schemas["SetOrchestratorIdentityInput"];
export type ProjectRepositoryEntry = Schemas["ProjectRepositoryEntry"];
export type ProjectRepositoryList = Schemas["ProjectRepositoryList"];
export type ProjectRepositoryChange = Schemas["ProjectRepositoryChange"];
export type AddProjectRepositoryInput = Schemas["AddProjectRepositoryInput"];
export type RepositoryRequest = Schemas["RepositoryRequest"];
export type RepositoryRequestNotificationMetadata = Schemas["RepositoryRequestNotificationMetadata"];
export type EnsureChatOrchestratorInput = Schemas["EnsureChatOrchestratorInput"];
export type EnsureChatOrchestratorResult = Schemas["EnsureChatOrchestratorResult"];
export type ProjectTrackerIntake = Schemas["ProjectTrackerIntake"];
export type ProjectEnvironment = Schemas["ProjectEnvironment"];
export type ProjectEnvironmentVariable = Schemas["ProjectEnvironmentVariable"];
export type PutProjectEnvironmentInput = Schemas["PutProjectEnvironmentInput"];
export type Secret = Schemas["Secret"];
export type SecretList = Schemas["SecretList"];
export type SecretMode = Schemas["SecretMode"];
export type SecretInjection = Schemas["SecretInjection"];
export type CreateSecretInput = Schemas["CreateSecretInput"];
export type UpdateSecretInput = Schemas["UpdateSecretInput"];
export type SecretUse = Schemas["SecretUse"];
export type SecretUseList = Schemas["SecretUseList"];
export type SessionCommandRun = Schemas["SessionCommandRun"];
export type SessionCommandRunList = Schemas["SessionCommandRunList"];
export type RunSessionCommandInput = Schemas["RunSessionCommandInput"];
export type ProjectIntakeStatus = Schemas["ProjectIntakeStatus"];
export type BrowserSignins = Schemas["BrowserSignins"];
export type Cue = Schemas["Cue"];
export type CueDefinitionInput = Schemas["CueDefinitionInput"];
export type InvokeCueInput = Schemas["InvokeCueInput"];
export type InvokeCueResult = Schemas["InvokeCueResult"];

export type Automation = Schemas["Automation"];
export type AutomationRun = Schemas["AutomationRun"];
export type AutomationRunStatus = Schemas["AutomationRunStatus"];
export type AutomationHarness = Schemas["AutomationHarness"];
export type AutomationMode = Schemas["AutomationMode"];
export type AutomationList = Schemas["AutomationList"];
export type AutomationRunList = Schemas["AutomationRunList"];
export type AutomationSubscription = Schemas["AutomationSubscription"];
export type CreateAutomationInput = Schemas["CreateAutomationInput"];
export type UpdateAutomationInput = Schemas["UpdateAutomationInput"];

export type Goal = Schemas["Goal"];
export type GoalStep = Schemas["GoalStep"];
export type GoalWorker = Schemas["GoalWorker"];
export type GoalState = Schemas["GoalState"];
export type GoalStatus = Schemas["GoalStatus"];
export type GoalStepStatus = Schemas["GoalStepStatus"];
export type GoalStepResolution = Schemas["GoalStepResolution"];
export type GoalList = Schemas["GoalList"];
export type GoalEnvelope = Schemas["GoalEnvelope"];
export type GoalStepInput = Schemas["GoalStepInput"];
export type CreateGoalInput = Schemas["CreateGoalInput"];
export type UpdateGoalInput = Schemas["UpdateGoalInput"];
export type SetGoalPlanInput = Schemas["SetGoalPlanInput"];
export type UpdateGoalStepInput = Schemas["UpdateGoalStepInput"];
export type GoalAction = "start" | "pause" | "cancel" | "replan";

export type ServiceKey = Schemas["ServiceKey"];
export type ServiceKeyLevel = Schemas["ServiceKeyLevel"];
export type ServiceKeyList = Schemas["ServiceKeyList"];
export type ServiceKeyComputer = Schemas["ServiceKeyComputer"];
export type SetServiceKeyComputersInput = Schemas["SetServiceKeyComputersInput"];
export type CreateServiceKeyInput = Schemas["CreateServiceKeyInput"];
export type CreatedServiceKey = Schemas["CreatedServiceKey"];

export type SlackConnection = Schemas["SlackConnection"];
export type SlackConnectionResponse = Schemas["SlackConnectionResponse"];
export type SlackAuthorization = Schemas["SlackAuthorization"];
export type ConnectSlackInput = Schemas["ConnectSlackInput"];
export type SlackBot = Schemas["SlackBot"];
export type UpdateSlackBotInput = Schemas["UpdateSlackBotInput"];
export type SlackBotList = Schemas["SlackBotList"];
export type SlackChannel = Schemas["SlackChannel"];
export type SlackChannelList = Schemas["SlackChannelList"];
/** The orchestrator a bot belongs to: a Cloud project, or with hostId a project on that computer. */
export type SlackBotPlace = Pick<SlackBot, "projectId" | "hostId">;
export type SlackBotResponse = Schemas["SlackBotResponse"];

export type CustomModelProtocol = Schemas["CustomModelProtocol"];
export type CustomModelAuthStyle = Schemas["CustomModelAuthStyle"];
export type CustomModelListStatus = Schemas["CustomModelListStatus"];
export type CustomModelCheck = Schemas["CustomModelCheck"];
export type CustomListedModel = Schemas["CustomListedModel"];
export type CustomManualModel = Schemas["CustomManualModel"];
export type CustomManualModelInput = Schemas["CustomManualModelInput"];
export type CustomModelConnection = Schemas["CustomModelConnection"];
export type CustomModelConnectionList = Schemas["CustomModelConnectionList"];
export type CreateCustomModelConnectionInput = Schemas["CreateCustomModelConnectionInput"];
export type UpdateCustomModelConnectionInput = Schemas["UpdateCustomModelConnectionInput"];
export type VerifyCustomModelInput = Schemas["VerifyCustomModelInput"];
export type CustomModelCheckResult = Schemas["CustomModelCheckResult"];

export type ArtifactShareCommentAnchor = Schemas["ArtifactShareCommentAnchor"];
export type ArtifactShareCommentLineRange = Schemas["ArtifactShareCommentLineRange"];
export type ArtifactShareCommentRegion = Schemas["ArtifactShareCommentRegion"];
export type ArtifactShareCommentAuthor = Schemas["ArtifactShareCommentAuthor"];
export type ArtifactShareComment = Schemas["ArtifactShareComment"];
export type ArtifactShareCommentThreadStatus = Schemas["ArtifactShareCommentThreadStatus"];
export type ArtifactShareCommentThread = Schemas["ArtifactShareCommentThread"];
export type ArtifactShareCommentsSnapshot = Schemas["ArtifactShareCommentsSnapshot"];
export type ArtifactShareThreadCreateInput = Schemas["ArtifactShareThreadCreateInput"];
export type ArtifactShareReplyInput = Schemas["ArtifactShareReplyInput"];
export type ArtifactShareThreadStatusInput = Schemas["ArtifactShareThreadStatusInput"];
export type ArtifactShareCommentEditInput = Schemas["ArtifactShareCommentEditInput"];

export type GitHubInstallationStatus = Schemas["GitHubInstallationStatus"];
export type GitHubSyncStatus = Schemas["GitHubSyncStatus"];
export type GitHubInstallation = Schemas["GitHubInstallation"];
export type GitHubInstallationStart = Schemas["GitHubInstallationStart"];
export type GitHubUserInstallation = Schemas["GitHubUserInstallation"];
export type GitHubUserConnection = Schemas["GitHubUserConnection"];
export type GitHubUserAuthorizationStart =
  Schemas["GitHubUserAuthorizationStart"];
export type GitHubRepositoryAccessState =
  Schemas["GitHubRepositoryAccessState"];
export type GitHubRepository = Schemas["GitHubRepository"];
export type GitHubRepositoryPage = Schemas["GitHubRepositoryPage"];
export type CreateGitHubProjectInput = Schemas["CreateGitHubProjectInput"];
export type CreateGitHubScratchProjectInput =
  Schemas["CreateGitHubScratchProjectInput"];
export type CreateGitHubScratchProjectResponse =
  Schemas["CreateGitHubScratchProjectResponse"];

export type Session = Schemas["Session"];
export type SessionForkOptions = Schemas["SessionForkOptions"];
export type ForkSessionInput = Schemas["ForkSessionInput"];
export type SessionArtifact = Schemas["SessionArtifact"];
export type SessionArtifactList = Schemas["SessionArtifactList"];
export type SessionArtifactAccess = Schemas["SessionArtifactAccess"];
export type SessionRenderAccess = Schemas["SessionRenderAccess"];
export type SessionArtifactResult = Schemas["SessionArtifactResult"];
export type SaveSessionArtifactInput = Schemas["SaveSessionArtifactInput"];
export type SessionArtifactVersionSummary = Schemas["SessionArtifactVersionSummary"];
export type SessionArtifactVersionList = Schemas["SessionArtifactVersionList"];
export type SessionArtifactVersion = Schemas["SessionArtifactVersion"];
export type ChatSearchHit = Schemas["ChatSearchHit"];
export type ChatSearchResults = Schemas["ChatSearchResults"];
export type LinkedPullRequest = Schemas["LinkedPullRequest"];
export type SessionOutputType = Schemas["SessionOutputType"];
export type RequestedOutput = Schemas["RequestedOutput"];
export type SessionStartupError = Schemas["SessionStartupError"];
export type SessionKind = Schemas["SessionKind"];
export type SessionMode = Schemas["SessionMode"];
export type SessionActivityState = Schemas["SessionActivityState"];
export type SessionStatus = Schemas["SessionStatus"];
export type Turn = Schemas["Turn"];
export type CreateSessionInput = Schemas["CreateSessionInput"];
export type DeleteSessionResponse = Schemas["DeleteSessionResponse"];
export type UpdateSessionInput = Schemas["UpdateSessionInput"];
export type SessionPinResponse = Schemas["SessionPinResponse"];
export type SessionReadResponse = Schemas["SessionReadResponse"];
export type SessionAgentUsageLimit = Schemas["SessionAgentUsageLimit"];
export type SessionAgentUsageLimitResponse =
  Schemas["SessionAgentUsageLimitResponse"];
export type SessionPage = Schemas["SessionPage"];
export type SessionFolder = Schemas["SessionFolder"];
export type SessionFolderList = Schemas["SessionFolderList"];
export type SessionFolderResult = Schemas["SessionFolderResult"];
export type SessionFolderCreated = Schemas["SessionFolderCreated"];
export type CreateSessionFolderInput = Schemas["CreateSessionFolderInput"];
export type AssignSessionFolderInput = Schemas["AssignSessionFolderInput"];
export type SessionInterfaceMode = Schemas["SessionInterfaceMode"];
export type SessionInterfaceTransitionPolicy =
  Schemas["SessionInterfaceTransitionPolicy"];
export type SessionInterfaceTransitionPhase =
  Schemas["SessionInterfaceTransitionPhase"];
export type SessionInterfaceTransition =
  Schemas["SessionInterfaceTransition"];
export type SavedTerminal = Schemas["SavedTerminal"];
export type SessionInterfaceTransitionStatus =
  Schemas["SessionInterfaceTransitionStatus"];
export type StartSessionInterfaceTransitionInput =
  Schemas["StartSessionInterfaceTransitionInput"];

export type PullRequestState = Schemas["PullRequestState"];
export type CIState = Schemas["CIState"];
export type PullRequestCheckStatus = Schemas["PullRequestCheckStatus"];
export type ReviewDecision = Schemas["ReviewDecision"];
export type MergeabilityState = Schemas["MergeabilityState"];
export type PullRequestFailingCheck = Schemas["PullRequestFailingCheck"];
export type PullRequestCISummary = Schemas["PullRequestCISummary"];
export type PullRequestReviewCommentLink =
  Schemas["PullRequestReviewCommentLink"];
export type PullRequestUnresolvedReviewer =
  Schemas["PullRequestUnresolvedReviewer"];
export type PullRequestSubmittedReview =
  Schemas["PullRequestSubmittedReview"];
export type PullRequestReviewSummary = Schemas["PullRequestReviewSummary"];
export type PullRequestConflictFile = Schemas["PullRequestConflictFile"];
export type PullRequestMergeabilitySummary =
  Schemas["PullRequestMergeabilitySummary"];
export type PullRequestMergeAccess = Schemas["PullRequestMergeAccess"];
export type PullRequestSummary = Schemas["PullRequestSummary"];
export type SessionPullRequests = Schemas["SessionPullRequests"];

export type AOReviewRunStatus = Schemas["AOReviewRunStatus"];
export type AOReviewVerdict = Schemas["AOReviewVerdict"];
export type AOReviewState = Schemas["AOReviewState"];
export type AOReviewRun = Schemas["AOReviewRun"];
export type AOPullRequestReviewState = Schemas["AOPullRequestReviewState"];
export type SessionReviewState = Schemas["SessionReviewState"];

export type ClientEvent = Schemas["ClientEvent"];
export type ClientEventPage = Schemas["ClientEventPage"];
export type UserMessageEvent = Schemas["UserMessageEvent"];
export type AssistantDeltaEvent = Schemas["AssistantDeltaEvent"];
export type TurnStartedEvent = Schemas["TurnStartedEvent"];
export type TurnCompletedEvent = Schemas["TurnCompletedEvent"];
export type TurnInterruptedEvent = Schemas["TurnInterruptedEvent"];
export type TurnAbortedEvent = Schemas["TurnAbortedEvent"];
export type InterruptRequestedEvent = Schemas["InterruptRequestedEvent"];

export type TerminalKind = Schemas["TerminalKind"];
export type TerminalScope = Schemas["TerminalScope"];
export type TerminalTicket = Schemas["TerminalTicket"];

export type WorkspaceEntry = Schemas["WorkspaceEntry"];
export type WorkspaceEntryPage = Schemas["WorkspaceEntryPage"];
export type WorkspaceFile = Schemas["WorkspaceFile"];
export type WorkspaceFileWriteInput = Schemas["WorkspaceFileWriteInput"];
export type WorkspaceFileStatus = Schemas["WorkspaceFileStatus"];
export type WorkspaceDiffFile = Schemas["WorkspaceDiffFile"];
export type WorkspaceDiffFileDetail = Schemas["WorkspaceDiffFileDetail"];
export type WorkspaceDiff = Schemas["WorkspaceDiff"];

export type ProviderName = Schemas["ProviderName"];
export type ProviderPublicConfig = Schemas["ProviderPublicConfig"];
export type RedactedProviderConnection =
  Schemas["RedactedProviderConnection"];
export type PutAgentProviderConnectionInput =
  Schemas["PutAgentProviderConnectionInput"];

export type ComputeProviderList = Schemas["ComputeProviderList"];
export type ComputeProvider = Schemas["ComputeProvider"];
export type ComputeProviderCapabilities =
  Schemas["ComputeProviderCapabilities"];
export type ComputeProviderSize = Schemas["ComputeProviderSize"];
export type ComputeProviderField = Schemas["ComputeProviderField"];
export type ComputeProviderFieldOption = Schemas["ComputeProviderFieldOption"];
export type ComputeConnectionList = Schemas["ComputeConnectionList"];
export type ComputeConnection = Schemas["ComputeConnection"];
export type ComputeConnectionValidation =
  Schemas["ComputeConnectionValidation"];
export type ComputeConnectionPrepare = Schemas["ComputeConnectionPrepare"];
export type CreateComputeConnectionInput =
  Schemas["CreateComputeConnectionInput"];
export type UpdateComputeConnectionInput =
  Schemas["UpdateComputeConnectionInput"];
export type SessionCompute = Schemas["SessionCompute"];
export type SessionFailureOwner = Schemas["SessionFailureOwner"];
export type ProjectDefaultComputeConnectionId =
  Schemas["ProjectDefaultComputeConnectionId"];

export type WorkerBootstrapInput = Schemas["WorkerBootstrapInput"];
export type WorkerLaunchContext = Schemas["WorkerLaunchContext"];
export type WorkerBootstrapResponse = Schemas["WorkerBootstrapResponse"];
export type WorkerHeartbeatInput = Schemas["WorkerHeartbeatInput"];
export type WorkerHeartbeatResponse = Schemas["WorkerHeartbeatResponse"];
export type WorkerReadyPayload = Schemas["WorkerReadyPayload"];
export type WorkerOutputPayload = Schemas["WorkerOutputPayload"];
export type WorkerActivityPayload = Schemas["WorkerActivityPayload"];
export type WorkerReadyEventInput = Schemas["WorkerReadyEventInput"];
export type WorkerOutputEventInput = Schemas["WorkerOutputEventInput"];
export type WorkerActivityEventInput = Schemas["WorkerActivityEventInput"];
export type WorkerEventInput = Schemas["WorkerEventInput"];
export type WorkerOKResponse = Schemas["WorkerOKResponse"];
export type WorkerTurn = Schemas["WorkerTurn"];
export type WorkerClaimTurnResponse = Schemas["WorkerClaimTurnResponse"];
export type WorkerCancellationResponse =
  Schemas["WorkerCancellationResponse"];
export type WorkerCompleteTurnInput = Schemas["WorkerCompleteTurnInput"];
export type WorkerFailTurnInput = Schemas["WorkerFailTurnInput"];
export type WorkerFinishTurnResponse = Schemas["WorkerFinishTurnResponse"];
export type WorkerCredentialResponse = Schemas["WorkerCredentialResponse"];
export type WorkerCheckoutGrantResponse =
  Schemas["WorkerCheckoutGrantResponse"];
export type CreateWorkerChildInput = Schemas["CreateWorkerChildInput"];
export type SendMessageInput = Schemas["SendMessageInput"];
export type SteerTurnInput = Schemas["SteerTurnInput"];
export type MentionToken = Schemas["MentionToken"];
export type EventMention = Schemas["EventMention"];
export type MentionCandidates = Schemas["MentionCandidates"];
export type Aside = Schemas["Aside"];
export type AsideAnchor = Schemas["AsideAnchor"];
export type AsideMessage = Schemas["AsideMessage"];
export type AsideReply = Schemas["AsideReply"];
export type AsideThread = Schemas["AsideThread"];
export type AsideReplyInput = Schemas["AsideReplyInput"];
export type AsideReplyEvent = Schemas["AsideReplyEvent"];
export type AsidePerson = Schemas["AsidePerson"];
export type AsideSentMessage = Schemas["AsideSentMessage"];
export type AsideCreateInput = Schemas["AsideCreateInput"];
export type AsideCreatedEvent = Schemas["AsideCreatedEvent"];
export type AsideResolvedEvent = Schemas["AsideResolvedEvent"];
export type AsideReopenedEvent = Schemas["AsideReopenedEvent"];
export type FromAside = Schemas["FromAside"];
export type AsideReplyEditedEvent = Schemas["AsideReplyEditedEvent"];
export type AsideReplyDeletedEvent = Schemas["AsideReplyDeletedEvent"];
export type AsideDeletedEvent = Schemas["AsideDeletedEvent"];
export type AsideHistoryEntry = Schemas["AsideHistoryEntry"];
export type CommentThread = Schemas["CommentThread"];
export type CommentThreadPage = Schemas["CommentThreadPage"];
export type CommentThreadParticipant = Schemas["CommentThreadParticipant"];
export type ChatMessageInput = Schemas["ChatMessageInput"];
export type ChatApprovalDecisionInput = Schemas["ChatApprovalDecisionInput"];
export type ChatInputResolveInput = Schemas["ChatInputResolveInput"];
export type TurnSteeredEvent = Schemas["TurnSteeredEvent"];
export type TurnSteerRequestedEvent = Schemas["TurnSteerRequestedEvent"];
export type TurnSteerFailedEvent = Schemas["TurnSteerFailedEvent"];
export type AgentSwitchedEvent = Schemas["AgentSwitchedEvent"];
export type CloudAgentAccount = Schemas["CloudAgentAccount"];
export type CloudTokenCounts = Schemas["CloudTokenCounts"];
export type CloudTokenUsageByModel = Schemas["CloudTokenUsageByModel"];
export type CloudTokenUsageHour = Schemas["CloudTokenUsageHour"];
export type CloudSessionTokenUsage = Schemas["CloudSessionTokenUsage"];
export type CloudAgentAccountTokenUsage = Schemas["CloudAgentAccountTokenUsage"];
export type CloudAgentAccountLimits = Schemas["CloudAgentAccountLimits"];
export type CloudAgentAccountLimitWindow = Schemas["CloudAgentAccountLimitWindow"];
export type DailyBillingUsage = Schemas["DailyBillingUsage"];
export type DailySessionHours = Schemas["DailySessionHours"];
export type AddAgentAccountInput = Schemas["AddAgentAccountInput"];
export type RenameAgentAccountInput = Schemas["RenameAgentAccountInput"];
export type SessionAgentAccount = Schemas["SessionAgentAccount"];
export type SwitchSessionAgentAccountInput = Schemas["SwitchSessionAgentAccountInput"];
export type EditQueuedMessageInput = Schemas["EditQueuedMessageInput"];
export type UserMessageEditedEvent = Schemas["UserMessageEditedEvent"];
export type ChatModel = Schemas["ChatModel"];
export type ChatModelsResponse = Schemas["ChatModelsResponse"];
export type CloudHarnessVersions = Schemas["CloudHarnessVersions"];
export type CloudHarnessVersion = Schemas["CloudHarnessVersion"];
export type CloudHarnessInstallInput = Schemas["CloudHarnessInstallInput"];
export type DataRetention = Schemas["DataRetention"];
export type DataRetentionChange = Schemas["DataRetentionChange"];
export type PutDataRetentionInput = Schemas["PutDataRetentionInput"];
export type PutDefaultInterfaceInput = Schemas["PutDefaultInterfaceInput"];
export type WorkerWorkspaceListPayload =
  Schemas["WorkerWorkspaceListPayload"];
export type WorkerWorkspaceReadPayload =
  Schemas["WorkerWorkspaceReadPayload"];
export type WorkerWorkspaceWritePayload =
  Schemas["WorkerWorkspaceWritePayload"];
export type WorkerWorkspaceEntryPage =
  Schemas["WorkerWorkspaceEntryPage"];
export type WorkerTerminalOpenPayload =
  Schemas["WorkerTerminalOpenPayload"];
export type WorkerTerminalInputPayload =
  Schemas["WorkerTerminalInputPayload"];
export type WorkerTerminalResizePayload =
  Schemas["WorkerTerminalResizePayload"];
export type WorkerTerminalClosePayload =
  Schemas["WorkerTerminalClosePayload"];
export type WorkerTerminalOpenResult =
  Schemas["WorkerTerminalOpenResult"];
export type WorkerTerminalInputResult =
  Schemas["WorkerTerminalInputResult"];
export type WorkerTerminalResizeResult =
  Schemas["WorkerTerminalResizeResult"];
export type WorkerTerminalCloseResult =
  Schemas["WorkerTerminalCloseResult"];
export type WorkerWorkspaceListTransport =
  Schemas["WorkerWorkspaceListTransport"];
export type WorkerWorkspaceReadTransport =
  Schemas["WorkerWorkspaceReadTransport"];
export type WorkerWorkspaceWriteTransport =
  Schemas["WorkerWorkspaceWriteTransport"];
export type WorkerWorkspaceDiffTransport =
  Schemas["WorkerWorkspaceDiffTransport"];
export type WorkerTerminalOpenTransport =
  Schemas["WorkerTerminalOpenTransport"];
export type WorkerTerminalInputTransport =
  Schemas["WorkerTerminalInputTransport"];
export type WorkerTerminalResizeTransport =
  Schemas["WorkerTerminalResizeTransport"];
export type WorkerTerminalCloseTransport =
  Schemas["WorkerTerminalCloseTransport"];
export type WorkerTransportRequest = Schemas["WorkerTransportRequest"];
export type WorkerClaimTransportResponse =
  Schemas["WorkerClaimTransportResponse"];
export type WorkerTransportResult = Schemas["WorkerTransportResult"];
export type WorkerCompleteTransportInput =
  Schemas["WorkerCompleteTransportInput"];
export type WorkerFailTransportInput = Schemas["WorkerFailTransportInput"];
export type WorkerAgentTerminalResponse =
  Schemas["WorkerAgentTerminalResponse"];
export type WorkerTerminalExitInput = Schemas["WorkerTerminalExitInput"];
export type WorkerTerminalOutputInput =
  Schemas["WorkerTerminalOutputInput"];
export type WorkerTerminalOutputResponse =
  Schemas["WorkerTerminalOutputResponse"];

export interface PaginationOptions {
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface EventReplayOptions {
  after?: number;
  limit?: number;
  signal?: AbortSignal;
}

export interface IdempotentRequestOptions {
  idempotencyKey: string;
  signal?: AbortSignal;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

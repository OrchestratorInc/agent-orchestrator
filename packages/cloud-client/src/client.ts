import type {
  CreatedServiceKey,
  CreateServiceKeyInput,
  ServiceKeyList,
  ConnectSlackInput,
  SlackAuthorization,
  SlackBotList,
  SlackBotPlace,
  SlackBotResponse,
  SlackChannelList,
  SlackConnectionResponse,
  UpdateSlackBotInput,
  SetServiceKeyComputersInput,
  AgentProfile,
  ClientEvent,
  ClientEventPage,
  ComputeConnection,
  ComputeConnectionList,
  ComputeProviderList,
  CreateComputeConnectionInput,
  UpdateComputeConnectionInput,
  ChatMessageInput,
  ChatApprovalDecisionInput,
  ChatInputResolveInput,
  ChatModelsResponse,
  CreateWorkerChildInput,
  CreateGitHubProjectInput,
  CreateGitHubScratchProjectInput,
  CreateGitHubScratchProjectResponse,
  AddProjectRepositoryInput,
  CreateOrchestratorInput,
  EnsureChatOrchestratorInput,
  EnsureChatOrchestratorResult,
  ProjectRepositoryChange,
  ProjectRepositoryEntry,
  ProjectRepositoryList,
  RepositoryRequest,
  SavedSignInList,
  SessionSignIn,
  SessionSignInList,
  SignInLink,
  OrchestratorMode,
  ProjectRoutineList,
  NeedsYouList,
  ProjectFollowUpList,
  SetOrchestratorIdentityInput,
  CreateProjectInput,
  CreateSessionInput,
  CurrentAccount,
  DeleteProjectResponse,
  DeleteSessionResponse,
  SessionPinResponse,
  SessionReadResponse,
  SessionAgentUsageLimitResponse,
  UpdateSessionInput,
  ErrorEnvelope,
  EventReplayOptions,
  GitHubInstallation,
  GitHubInstallationStart,
  GitHubRepositoryPage,
  GitHubUserAuthorizationStart,
  GitHubUserConnection,
  IdempotentRequestOptions,
  PaginationOptions,
  Project,
  ProjectPage,
  ProjectSettingsInput,
  ProjectEnvironment,
  PutProjectEnvironmentInput,
  CreateSecretInput,
  Secret,
  SecretList,
  SessionCommandRun,
  SessionCommandRunList,
  RunSessionCommandInput,
  UpdateSecretInput,
  ProjectIntakeStatus,
  Cue,
  CueDefinitionInput,
  InvokeCueResult,
  Automation,
  AutomationList,
  AutomationRun,
  AutomationRunList,
  AutomationSubscription,
  CreateAutomationInput,
  UpdateAutomationInput,
  DataRetention,
  DataRetentionChange,
  PutAgentProviderConnectionInput,
  PutDataRetentionInput,
  PutDefaultInterfaceInput,
  RedactedProviderConnection,
  RequestOptions,
  SavedTerminal,
  Session,
  SessionArtifactAccess,
  SessionRenderAccess,
  SessionArtifactList,
  SessionInterfaceTransition,
  SessionInterfaceTransitionStatus,
  StartSessionInterfaceTransitionInput,
  SessionPage,
  SessionFolderList,
  SessionFolderResult,
  SessionFolderCreated,
  CreateSessionFolderInput,
  AssignSessionFolderInput,
  SessionPullRequests,
  SessionReviewState,
  SendMessageInput,
  SteerTurnInput,
  EditQueuedMessageInput,
  TerminalKind,
  TerminalTicket,
  TurnSteeredEvent,
  TurnSteerRequestedEvent,
  UpdateProjectInput,
  UserMessageEvent,
  UserMessageEditedEvent,
  WorkerBootstrapInput,
  WorkerBootstrapResponse,
  WorkerCancellationResponse,
  WorkerCheckoutGrantResponse,
  WorkerCompleteTransportInput,
  WorkerCompleteTurnInput,
  WorkerCredentialResponse,
  WorkerEventInput,
  WorkerFailTransportInput,
  WorkerFailTurnInput,
  WorkerFinishTurnResponse,
  WorkerHeartbeatInput,
  WorkerHeartbeatResponse,
  WorkerAgentTerminalResponse,
  WorkerOKResponse,
  WorkerTerminalExitInput,
  WorkerTerminalOutputInput,
  WorkerTerminalOutputResponse,
  WorkerTransportRequest,
  WorkerTurn,
  WorkspaceDiff,
  WorkspaceDiffFileDetail,
  WorkspaceEntryPage,
  WorkspaceFile,
  WorkspaceFileWriteInput,
  ChatSearchResults,
  SaveSessionArtifactInput,
  SessionArtifactResult,
  SessionArtifactVersion,
  SessionArtifactVersionList,
} from "./types.js";

type MaybePromise<T> = T | Promise<T>;

export interface CloudClientConfig {
  baseUrl: string;
  getAccessToken: () => MaybePromise<string | null | undefined>;
  fetch?: typeof globalThis.fetch;
}

export interface WorkerClientConfig {
  baseUrl: string;
  getWorkerToken: () => MaybePromise<string | null | undefined>;
  fetch?: typeof globalThis.fetch;
}

interface JSONRequestOptions extends RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  idempotencyKey?: string;
  ifMatch?: string;
  cache?: RequestCache;
}

export class CloudApiError extends Error {
  readonly telemetryCode: string = "CLOUD_API_ERROR";
  readonly status: number;
  readonly code: string;
  readonly requestId: string;
  readonly details?: Record<string, unknown>;
  readonly envelope: ErrorEnvelope;

  constructor(status: number, envelope: ErrorEnvelope) {
    super(envelope.message);
    this.name = "CloudApiError";
    this.status = status;
    this.code = envelope.code;
    this.requestId = envelope.requestId;
    this.details = envelope.details;
    this.envelope = envelope;
  }
}

export class CloudClient {
  readonly baseUrl: string;

  private readonly getAccessToken: CloudClientConfig["getAccessToken"];
  private readonly fetch: typeof globalThis.fetch;

  constructor(config: CloudClientConfig) {
    const baseUrl = new URL(config.baseUrl);
    if (baseUrl.search || baseUrl.hash) {
      throw new TypeError("Cloud API baseUrl must not contain a query or fragment.");
    }

    this.baseUrl = baseUrl.toString().replace(/\/+$/, "");
    this.getAccessToken = config.getAccessToken;
    this.fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
  }

  getCurrentAccount(options: RequestOptions = {}): Promise<CurrentAccount> {
    return this.request("/api/cloud/v1/me", options);
  }

  /** How long the signed-in user's Cloud sessions and their conversation content are kept. */
  getDataRetention(options: RequestOptions = {}): Promise<DataRetention> {
    return this.request("/api/cloud/v1/me/data-retention", options);
  }

  /**
   * Choose how long the signed-in user's Cloud sessions are kept. With
   * `dryRun` nothing changes; both modes count the sessions the period deletes.
   */
  putDataRetention(input: PutDataRetentionInput, options: RequestOptions = {}): Promise<DataRetentionChange> {
    return this.request("/api/cloud/v1/me/data-retention", {
      method: "PUT", body: input, signal: options.signal,
    });
  }

  /**
   * Records the caller's current default worker session interface; the workers
   * their orchestrators spawn start in it.
   */
  putDefaultInterface(input: PutDefaultInterfaceInput, options: RequestOptions = {}): Promise<PutDefaultInterfaceInput> {
    return this.request("/api/cloud/v1/me/default-interface", {
      method: "PUT", body: input, signal: options.signal,
    });
  }

  async listAgents(
    orgId: string,
    options: RequestOptions = {},
  ): Promise<AgentProfile[]> {
    const response = await this.request<{ agents: AgentProfile[] }>(
      this.orgPath(orgId, "/agents"),
      options,
    );
    return response.agents;
  }

  listProjects(
    orgId: string,
    options: PaginationOptions = {},
  ): Promise<ProjectPage> {
    return this.request(
      this.withQuery(this.orgPath(orgId, "/projects"), {
        cursor: options.cursor,
        limit: options.limit,
      }),
      { signal: options.signal },
    );
  }

  createProject(
    orgId: string,
    input: CreateProjectInput,
    options: IdempotentRequestOptions,
  ): Promise<{ project: Project }> {
    return this.request(this.orgPath(orgId, "/projects"), {
      method: "POST",
      body: input,
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    });
  }

  getProject(orgId: string, projectId: string, options: RequestOptions = {}): Promise<{ project: Project }> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}`), options);
  }

  updateProjectSettings(orgId: string, projectId: string, input: ProjectSettingsInput, options: RequestOptions = {}): Promise<{ project: Project }> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/settings`), {
      method: "PATCH", body: input, signal: options.signal,
    });
  }

  /** Creates an Orchestrator V2 orchestrator: a project with no repository yet, the caller's own. */
  createOrchestrator(orgId: string, input: CreateOrchestratorInput, options: IdempotentRequestOptions): Promise<{ project: Project }> {
    return this.request(this.orgPath(orgId, "/orchestrators"), {
      method: "POST",
      body: input,
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    });
  }

  /** Changes the name, look, objective or setup state of the project's orchestrator. */
  setOrchestratorIdentity(orgId: string, projectId: string, input: SetOrchestratorIdentityInput, options: RequestOptions = {}): Promise<{ project: Project }> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/identity`), {
      method: "PATCH", body: input, signal: options.signal,
    });
  }

  /** Switches the project's orchestrator between V1 and V2, for everyone in it. */
  setOrchestratorMode(orgId: string, projectId: string, mode: OrchestratorMode, options: RequestOptions = {}): Promise<{ project: Project }> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/orchestrator-mode`), {
      method: "PATCH", body: { mode }, signal: options.signal,
    });
  }

  /** What the project's orchestrator does on a schedule. */
  listProjectRoutines(orgId: string, projectId: string, options: RequestOptions = {}): Promise<ProjectRoutineList> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/routines`), options);
  }

  pauseProjectRoutine(orgId: string, projectId: string, routineId: string, paused: boolean, options: RequestOptions = {}): Promise<ProjectRoutineList> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/routines/${encodeURIComponent(routineId)}/pause`), {
      method: "POST", body: { paused }, signal: options.signal,
    });
  }

  /** What an orchestrator's workers wait on the user for, with orchestrator.needs-you. */
  listNeedsYou(orgId: string, projectId: string, options: RequestOptions = {}): Promise<NeedsYouList> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/needs-you`), options);
  }

  /** The reminders and watches the project's orchestrator set up, with orchestrator.follow-ups. */
  listProjectFollowUps(orgId: string, projectId: string, options: RequestOptions = {}): Promise<ProjectFollowUpList> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/follow-ups`), options);
  }

  cancelProjectFollowUp(orgId: string, projectId: string, followUpId: string, options: RequestOptions = {}): Promise<ProjectFollowUpList> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/follow-ups/${encodeURIComponent(followUpId)}/cancel`), {
      method: "POST", signal: options.signal,
    });
  }

  listProjectRepositories(orgId: string, projectId: string, options: RequestOptions = {}): Promise<ProjectRepositoryList> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/repos`), options);
  }

  addProjectRepository(orgId: string, projectId: string, input: AddProjectRepositoryInput, options: RequestOptions = {}): Promise<ProjectRepositoryChange> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/repos`), {
      method: "POST", body: input, signal: options.signal,
    });
  }

  removeProjectRepository(orgId: string, projectId: string, name: string, options: RequestOptions = {}): Promise<ProjectRepositoryChange> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/repos/${encodeURIComponent(name)}`), {
      method: "DELETE", signal: options.signal,
    });
  }

  /** The project's repository requests (sessions asking for a repository outside the project), pending first. */
  listProjectRepositoryRequests(
    orgId: string,
    projectId: string,
    options: RequestOptions & { status?: "all" | "pending"; sessionId?: string } = {},
  ): Promise<{ repositoryRequests: RepositoryRequest[] }> {
    return this.request(
      this.withQuery(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/repository-requests`), {
        status: options.status,
        sessionId: options.sessionId,
      }),
      { signal: options.signal },
    );
  }

  /** The sign-ins the caller saved in the project, never what they hold. */
  listSavedSignIns(orgId: string, projectId: string, options: RequestOptions = {}): Promise<SavedSignInList> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/sign-ins`), { signal: options.signal });
  }

  /** Deletes one of the caller's saved sign-ins and takes it off their running sessions. */
  deleteSavedSignIn(orgId: string, projectId: string, savedSignInId: string, options: RequestOptions = {}): Promise<SavedSignInList> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/sign-ins/${encodeURIComponent(savedSignInId)}`), {
      method: "DELETE", signal: options.signal,
    });
  }

  /** Deletes all the sign-ins the caller saved in the project and takes them off their running sessions. */
  deleteSavedSignIns(orgId: string, projectId: string, options: RequestOptions = {}): Promise<SavedSignInList> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/sign-ins`), {
      method: "DELETE", signal: options.signal,
    });
  }

  /** The session's sign-ins, for the person who started it; anyone else gets none. */
  listSessionSignIns(orgId: string, sessionId: string, options: RequestOptions = {}): Promise<SessionSignInList> {
    return this.request(this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/sign-ins`), { signal: options.signal });
  }

  /** Opens the private window in which the person signs in themselves. */
  openSessionSignIn(orgId: string, sessionId: string, signInId: string, options: RequestOptions = {}): Promise<SessionSignIn> {
    return this.signInAction(orgId, sessionId, signInId, "open", undefined, options);
  }

  /** Makes a short-lived link to the control plane's own page, where the person signs in in any browser. It opens nothing for anyone else. */
  createSignInLink(orgId: string, sessionId: string, signInId: string, options: RequestOptions = {}): Promise<SignInLink> {
    return this.signInAction(orgId, sessionId, signInId, "link", undefined, options);
  }

  /** The person is signed in, in the window with this windowId. Saving it for their next sessions is their explicit choice. */
  finishSessionSignIn(orgId: string, sessionId: string, signInId: string, windowId: string, save: boolean, options: RequestOptions = {}): Promise<SessionSignIn> {
    return this.signInAction(orgId, sessionId, signInId, "finish", { windowId, save }, options);
  }

  /** Whether the person sees themselves signed in in the saved copy. */
  checkSessionSignIn(orgId: string, sessionId: string, signInId: string, windowId: string, signedIn: boolean, options: RequestOptions = {}): Promise<SessionSignIn> {
    return this.signInAction(orgId, sessionId, signInId, "check", { windowId, signedIn }, options);
  }

  /** The person agreed that the agent gets a sign-in with their typed password in it. */
  allowSessionSignIn(orgId: string, sessionId: string, signInId: string, windowId: string, options: RequestOptions = {}): Promise<SessionSignIn> {
    return this.signInAction(orgId, sessionId, signInId, "allow", { windowId }, options);
  }

  closeSessionSignIn(orgId: string, sessionId: string, signInId: string, options: RequestOptions = {}): Promise<SessionSignIn> {
    return this.signInAction(orgId, sessionId, signInId, "close", undefined, options);
  }

  declineSessionSignIn(orgId: string, sessionId: string, signInId: string, options: RequestOptions = {}): Promise<SessionSignIn> {
    return this.signInAction(orgId, sessionId, signInId, "decline", undefined, options);
  }

  private signInAction<Answer = SessionSignIn>(
    orgId: string, sessionId: string, signInId: string, action: "open" | "link" | "finish" | "check" | "allow" | "close" | "decline",
    body: { windowId: string; save?: boolean; signedIn?: boolean } | undefined, options: RequestOptions,
  ): Promise<Answer> {
    return this.request(this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/sign-ins/${encodeURIComponent(signInId)}/${action}`), {
      method: "POST", ...(body ? { body } : {}), signal: options.signal,
    });
  }

  /** Adds the requested repository to the project, and to the session that asked while it runs. */
  approveRepositoryRequest(
    orgId: string,
    requestId: string,
    options: RequestOptions = {},
  ): Promise<{ repositoryRequest: RepositoryRequest; project: Project; repositories: ProjectRepositoryEntry[] }> {
    return this.request(this.orgPath(orgId, `/repository-requests/${encodeURIComponent(requestId)}/approve`), {
      method: "POST", signal: options.signal,
    });
  }

  declineRepositoryRequest(orgId: string, requestId: string, options: RequestOptions = {}): Promise<{ repositoryRequest: RepositoryRequest }> {
    return this.request(this.orgPath(orgId, `/repository-requests/${encodeURIComponent(requestId)}/decline`), {
      method: "POST", signal: options.signal,
    });
  }

  /** Brings the project's orchestrator to Chat: starts one, switches a terminal one, or answers the one in Chat. */
  ensureChatOrchestrator(orgId: string, projectId: string, input: EnsureChatOrchestratorInput = {}, options: RequestOptions = {}): Promise<EnsureChatOrchestratorResult> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/orchestrator/ensure-chat`), {
      method: "POST", body: input, signal: options.signal,
    });
  }

  getProjectEnvironment(orgId: string, projectId: string, options: RequestOptions = {}): Promise<ProjectEnvironment> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/environment`), options);
  }

  putProjectEnvironment(orgId: string, projectId: string, input: PutProjectEnvironmentInput, options: RequestOptions = {}): Promise<ProjectEnvironment> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/environment`), {
      method: "PUT", body: input, signal: options.signal,
    });
  }

  /** Commands people ran from a session's chat, and whether the caller may run one. */
  listCommandRuns(orgId: string, sessionId: string, options: RequestOptions = {}): Promise<SessionCommandRunList> {
    return this.request(this.orgPath(orgId, commandRunsPath(sessionId)), options);
  }

  runCommand(orgId: string, sessionId: string, input: RunSessionCommandInput, options: IdempotentRequestOptions): Promise<SessionCommandRun> {
    return this.request(this.orgPath(orgId, commandRunsPath(sessionId)), {
      method: "POST", body: input, idempotencyKey: options.idempotencyKey, signal: options.signal,
    });
  }

  getCommandRun(orgId: string, sessionId: string, runId: string, options: RequestOptions = {}): Promise<SessionCommandRun> {
    return this.request(this.orgPath(orgId, `${commandRunsPath(sessionId)}/${encodeURIComponent(runId)}`), options);
  }

  stopCommandRun(orgId: string, sessionId: string, runId: string, options: RequestOptions = {}): Promise<SessionCommandRun> {
    return this.request(this.orgPath(orgId, `${commandRunsPath(sessionId)}/${encodeURIComponent(runId)}`), { method: "DELETE", signal: options.signal });
  }

  /** Secrets never come back with their values. scope is a project id, or "me" for the caller's own. */
  listSecrets(orgId: string, scope: SecretScope, options: RequestOptions = {}): Promise<SecretList> {
    return this.request(this.orgPath(orgId, secretsPath(scope)), options);
  }

  createSecret(orgId: string, scope: SecretScope, input: CreateSecretInput, options: RequestOptions = {}): Promise<Secret> {
    return this.request(this.orgPath(orgId, secretsPath(scope)), { method: "POST", body: input, signal: options.signal });
  }

  /** revision is the secret's updatedAt as loaded: 412 PRECONDITION_FAILED once it changed. */
  updateSecret(orgId: string, scope: SecretScope, name: string, revision: string, input: UpdateSecretInput, options: RequestOptions = {}): Promise<Secret> {
    return this.request(this.orgPath(orgId, `${secretsPath(scope)}/${encodeURIComponent(name)}`), {
      method: "PUT", body: input, ifMatch: revision, signal: options.signal,
    });
  }

  async deleteSecret(orgId: string, scope: SecretScope, name: string, revision: string, options: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(this.orgPath(orgId, `${secretsPath(scope)}/${encodeURIComponent(name)}`), {
      method: "DELETE", ifMatch: revision, signal: options.signal,
    });
  }

  getProjectIntakeStatus(orgId: string, projectId: string, options: RequestOptions = {}): Promise<ProjectIntakeStatus> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/intake`), options);
  }

  listProjectCues(orgId: string, projectId: string, options: RequestOptions = {}): Promise<{ cues: Cue[] }> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/cues`), options);
  }

  createProjectCue(orgId: string, projectId: string, input: CueDefinitionInput, options: RequestOptions = {}): Promise<{ cue: Cue }> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/cues`), {
      method: "POST", body: input, signal: options.signal,
    });
  }

  updateProjectCue(orgId: string, cueId: string, input: CueDefinitionInput, options: RequestOptions = {}): Promise<{ cue: Cue }> {
    return this.request(this.orgPath(orgId, `/cues/${encodeURIComponent(cueId)}`), {
      method: "PATCH", body: input, signal: options.signal,
    });
  }

  async deleteProjectCue(orgId: string, cueId: string, options: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(this.orgPath(orgId, `/cues/${encodeURIComponent(cueId)}`), {
      method: "DELETE", signal: options.signal,
    });
  }

  invokeProjectCue(orgId: string, cueId: string, sessionId: string, options: RequestOptions & { idempotencyKey?: string } = {}): Promise<InvokeCueResult> {
    return this.request(this.orgPath(orgId, `/cues/${encodeURIComponent(cueId)}/invoke`), {
      method: "POST", body: { sessionId }, idempotencyKey: options.idempotencyKey, signal: options.signal,
    });
  }

  listAutomations(orgId: string, options: PaginationOptions & { projectId?: string } = {}): Promise<AutomationList> {
    return this.request(
      this.withQuery(this.orgPath(orgId, "/automations"), {
        cursor: options.cursor,
        limit: options.limit,
        projectId: options.projectId,
      }),
      { signal: options.signal },
    );
  }

  getAutomation(orgId: string, automationId: string, options: RequestOptions = {}): Promise<{ automation: Automation }> {
    return this.request(this.orgPath(orgId, `/automations/${encodeURIComponent(automationId)}`), options);
  }

  createAutomation(orgId: string, input: CreateAutomationInput, options: RequestOptions = {}): Promise<{ automation: Automation }> {
    return this.request(this.orgPath(orgId, "/automations"), {
      method: "POST", body: input, signal: options.signal,
    });
  }

  updateAutomation(orgId: string, automationId: string, input: UpdateAutomationInput, options: RequestOptions = {}): Promise<{ automation: Automation }> {
    return this.request(this.orgPath(orgId, `/automations/${encodeURIComponent(automationId)}`), {
      method: "PATCH", body: input, signal: options.signal,
    });
  }

  async deleteAutomation(orgId: string, automationId: string, options: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(this.orgPath(orgId, `/automations/${encodeURIComponent(automationId)}`), {
      method: "DELETE", signal: options.signal,
    });
  }

  listServiceKeys(orgId: string, options: RequestOptions = {}): Promise<ServiceKeyList> {
    return this.request(this.orgPath(orgId, "/service-keys"), options);
  }

  createServiceKey(orgId: string, input: CreateServiceKeyInput, options: RequestOptions = {}): Promise<CreatedServiceKey> {
    return this.request(this.orgPath(orgId, "/service-keys"), {
      method: "POST", body: input, signal: options.signal,
    });
  }

  async setServiceKeyComputers(orgId: string, keyId: string, input: SetServiceKeyComputersInput, options: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(this.orgPath(orgId, `/service-keys/${encodeURIComponent(keyId)}/computers`), {
      method: "PUT", body: input, signal: options.signal,
    });
  }

  async revokeServiceKey(orgId: string, keyId: string, options: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(this.orgPath(orgId, `/service-keys/${encodeURIComponent(keyId)}`), {
      method: "DELETE", signal: options.signal,
    });
  }

  getSlackConnection(orgId: string, options: RequestOptions = {}): Promise<SlackConnectionResponse> {
    return this.request(this.orgPath(orgId, "/slack"), options);
  }

  authorizeSlack(orgId: string, options: RequestOptions = {}): Promise<SlackAuthorization> {
    return this.request(this.orgPath(orgId, "/slack/authorize"), { method: "POST", signal: options.signal });
  }

  connectSlack(orgId: string, input: ConnectSlackInput, options: RequestOptions = {}): Promise<SlackConnectionResponse> {
    return this.request(this.orgPath(orgId, "/slack/connection"), { method: "POST", body: input, signal: options.signal });
  }

  async disconnectSlack(orgId: string, options: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(this.orgPath(orgId, "/slack"), { method: "DELETE", signal: options.signal });
  }

  listSlackBots(orgId: string, options: RequestOptions = {}): Promise<SlackBotList> {
    return this.request(this.orgPath(orgId, "/slack/bots"), options);
  }

  getSlackBot(orgId: string, place: SlackBotPlace, options: RequestOptions = {}): Promise<SlackBotResponse> {
    return this.request(this.slackBotPath(orgId, place), options);
  }

  createSlackBot(orgId: string, place: SlackBotPlace, options: RequestOptions = {}): Promise<SlackBotResponse> {
    return this.request(this.slackBotPath(orgId, place), { method: "POST", signal: options.signal });
  }

  updateSlackBot(orgId: string, place: SlackBotPlace, input: UpdateSlackBotInput, options: RequestOptions = {}): Promise<SlackBotResponse> {
    return this.request(this.slackBotPath(orgId, place), { method: "PATCH", body: input, signal: options.signal });
  }

  reinstallSlackBot(orgId: string, place: SlackBotPlace, options: RequestOptions = {}): Promise<SlackBotResponse> {
    return this.request(`${this.slackBotPath(orgId, place)}/reinstall`, { method: "POST", signal: options.signal });
  }

  listSlackBotChannels(orgId: string, place: SlackBotPlace, options: RequestOptions = {}): Promise<SlackChannelList> {
    return this.request(`${this.slackBotPath(orgId, place)}/channels`, options);
  }

  /** forget also drops a bot whose app Slack does not let the caller delete; the app stays in Slack. */
  async deleteSlackBot(orgId: string, place: SlackBotPlace, options: RequestOptions & { forget?: boolean } = {}): Promise<void> {
    await this.request<unknown>(this.withQuery(this.slackBotPath(orgId, place), {
      forget: options.forget ? "true" : undefined,
    }), { method: "DELETE", signal: options.signal });
  }

  private slackBotPath(orgId: string, { projectId, hostId }: SlackBotPlace): string {
    const computer = hostId === undefined ? "" : `/remote-hosts/${encodeURIComponent(hostId)}`;
    return this.orgPath(orgId, `${computer}/projects/${encodeURIComponent(projectId)}/slack-bot`);
  }

  listAutomationRuns(orgId: string, automationId: string, options: PaginationOptions = {}): Promise<AutomationRunList> {
    return this.request(
      this.withQuery(this.orgPath(orgId, `/automations/${encodeURIComponent(automationId)}/runs`), {
        cursor: options.cursor,
        limit: options.limit,
      }),
      { signal: options.signal },
    );
  }

  runAutomationNow(orgId: string, automationId: string, options: IdempotentRequestOptions): Promise<{ run: AutomationRun }> {
    return this.request(this.orgPath(orgId, `/automations/${encodeURIComponent(automationId)}/runs`), {
      method: "POST", idempotencyKey: options.idempotencyKey, signal: options.signal,
    });
  }

  setAutomationSubscription(orgId: string, automationId: string, subscribed: boolean, options: RequestOptions = {}): Promise<AutomationSubscription> {
    return this.request(this.orgPath(orgId, `/automations/${encodeURIComponent(automationId)}/subscription`), {
      method: subscribed ? "PUT" : "DELETE", signal: options.signal,
    });
  }

  updateProject(
    orgId: string,
    projectId: string,
    input: UpdateProjectInput,
    options: RequestOptions = {},
  ): Promise<{ project: Project }> {
    return this.request(
      this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}`),
      {
        method: "PATCH",
        body: input,
        signal: options.signal,
      },
    );
  }

  deleteProject(
    orgId: string,
    projectId: string,
    options: RequestOptions = {},
  ): Promise<DeleteProjectResponse> {
    return this.request(
      this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}`),
      {
        method: "DELETE",
        signal: options.signal,
      },
    );
  }

  getGitHubUserConnection(
    options: RequestOptions = {},
  ): Promise<GitHubUserConnection> {
    return this.request("/api/cloud/v1/github/user", options);
  }

  startGitHubUserAuthorization(
    options: RequestOptions = {},
  ): Promise<GitHubUserAuthorizationStart> {
    return this.request("/api/cloud/v1/github/user/authorize", {
      method: "POST",
      signal: options.signal,
    });
  }

  disconnectGitHubUser(options: RequestOptions = {}): Promise<void> {
    return this.request("/api/cloud/v1/github/user", {
      method: "DELETE",
      signal: options.signal,
    });
  }

  async listGitHubInstallations(
    orgId: string,
    options: RequestOptions = {},
  ): Promise<GitHubInstallation[]> {
    const response = await this.request<{
      installations: GitHubInstallation[];
    }>(this.orgPath(orgId, "/github/installations"), options);
    return response.installations;
  }

  startGitHubInstallation(
    orgId: string,
    options: RequestOptions = {},
  ): Promise<GitHubInstallationStart> {
    return this.request(this.orgPath(orgId, "/github/installations/start"), {
      method: "POST",
      signal: options.signal,
    });
  }

  syncGitHubInstallation(
    orgId: string,
    installationId: string,
    options: RequestOptions = {},
  ): Promise<{ installation: GitHubInstallation }> {
    return this.request(
      this.orgPath(
        orgId,
        `/github/installations/${encodeURIComponent(installationId)}/sync`,
      ),
      { method: "POST", signal: options.signal },
    );
  }

  disconnectGitHubInstallation(
    orgId: string,
    installationId: string,
    options: RequestOptions = {},
  ): Promise<{ installation: GitHubInstallation }> {
    return this.request(
      this.orgPath(
        orgId,
        `/github/installations/${encodeURIComponent(installationId)}/disconnect`,
      ),
      { method: "POST", signal: options.signal },
    );
  }

  listGitHubRepositories(
    orgId: string,
    options: PaginationOptions = {},
  ): Promise<GitHubRepositoryPage> {
    return this.request(
      this.withQuery(this.orgPath(orgId, "/github/repositories"), {
        cursor: options.cursor,
        limit: options.limit,
      }),
      { signal: options.signal },
    );
  }

  createProjectFromGitHub(
    orgId: string,
    input: CreateGitHubProjectInput,
    options: IdempotentRequestOptions,
  ): Promise<{ project: Project }> {
    return this.request(this.orgPath(orgId, "/github/projects"), {
      method: "POST",
      body: input,
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    });
  }

  createGitHubScratchProject(
    orgId: string,
    input: CreateGitHubScratchProjectInput,
    options: IdempotentRequestOptions,
  ): Promise<CreateGitHubScratchProjectResponse> {
    return this.request(this.orgPath(orgId, "/projects/scratch"), {
      method: "POST",
      body: input,
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    });
  }

  listSessions(
    orgId: string,
    options: PaginationOptions & { projectId?: string } = {},
  ): Promise<SessionPage> {
    return this.request(
      this.withQuery(this.orgPath(orgId, "/sessions"), {
        cursor: options.cursor,
        limit: options.limit,
        projectId: options.projectId,
      }),
      { signal: options.signal },
    );
  }

  getSession(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<{ session: Session }> {
    return this.request(
      this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}`),
      options,
    );
  }

  /** Lists a session's committed artifact files without waking its sandbox. */
  listArtifacts(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<SessionArtifactList> {
    return this.request(
      this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/artifacts`),
      options,
    );
  }

  /**
   * Returns a short-lived path prefix that serves the session's artifact files
   * without a bearer header. Append a file's URL-escaped path to filesPrefix.
   */
  getArtifactAccess(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<SessionArtifactAccess> {
    return this.request(
      this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/artifacts/access`),
      { method: "POST", signal: options.signal },
    );
  }

  /**
   * Returns a short-lived path that serves one of the session's chat renders
   * without a bearer header, for a sandboxed frame.
   */
  getRenderAccess(
    orgId: string,
    sessionId: string,
    renderId: string,
    options: RequestOptions = {},
  ): Promise<SessionRenderAccess> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/renders/${encodeURIComponent(renderId)}/access`,
      ),
      { method: "POST", signal: options.signal },
    );
  }

  /** Saves an edit of one artifact file; 409 artifact_changed when the file changed since it was read. */
  saveArtifact(
    orgId: string,
    sessionId: string,
    input: SaveSessionArtifactInput,
    options: RequestOptions = {},
  ): Promise<SessionArtifactResult> {
    return this.request(
      this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/artifacts/content`),
      { method: "PUT", body: input, signal: options.signal },
    );
  }

  /** Lists the kept versions of one artifact file, newest (the committed file) first. */
  listArtifactVersions(
    orgId: string,
    sessionId: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<SessionArtifactVersionList> {
    return this.request(
      this.withQuery(this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/artifacts/versions`), { path }),
      options,
    );
  }

  /** Returns one kept version of an artifact file with the start of its text. */
  getArtifactVersion(
    orgId: string,
    sessionId: string,
    path: string,
    version: number,
    options: RequestOptions = {},
  ): Promise<SessionArtifactVersion> {
    return this.request(
      this.withQuery(
        this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/artifacts/versions/${encodeURIComponent(String(version))}`),
        { path },
      ),
      options,
    );
  }

  /** Makes a kept version the committed file again, as its newest version. */
  restoreArtifactVersion(
    orgId: string,
    sessionId: string,
    path: string,
    version: number,
    options: RequestOptions = {},
  ): Promise<SessionArtifactResult> {
    return this.request(
      this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/artifacts/versions/restore`),
      { method: "POST", body: { path, version }, signal: options.signal },
    );
  }

  /** Starts a live session's exited terminal agent again in its worker. */
  restartSessionAgent(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<{ requested: boolean }> {
    return this.request(
      this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/agent/restart`),
      { method: "POST", signal: options.signal },
    );
  }

  /** Searches the chat messages of the organization's sessions, newest first. */
  searchChats(
    orgId: string,
    query: string,
    options: RequestOptions & { limit?: number } = {},
  ): Promise<ChatSearchResults> {
    return this.request(
      this.withQuery(this.orgPath(orgId, "/chat-search"), { q: query, limit: options.limit }),
      { signal: options.signal },
    );
  }

  /** Retries a session whose worker never started (see Session.startupError). */
  retrySessionStartup(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<{ session: Session }> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/startup-retry`,
      ),
      { method: "POST", signal: options.signal },
    );
  }

  getSessionInterfaceTransition(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<SessionInterfaceTransitionStatus> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/interface-transition`,
      ),
      options,
    );
  }

  /** The terminal chat a session had before it moved to Chat, with its output when asked for. */
  getSavedTerminal(
    orgId: string,
    sessionId: string,
    options: RequestOptions & { output?: boolean } = {},
  ): Promise<SavedTerminal> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/saved-terminal${options.output ? "?output=true" : ""}`,
      ),
      { signal: options.signal },
    );
  }

  startSessionInterfaceTransition(
    orgId: string,
    sessionId: string,
    input: StartSessionInterfaceTransitionInput,
    options: RequestOptions = {},
  ): Promise<{ transition: SessionInterfaceTransition }> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/interface-transition`,
      ),
      { method: "POST", body: input, signal: options.signal },
    );
  }

  cancelSessionInterfaceTransition(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<WorkerOKResponse> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/interface-transition`,
      ),
      { method: "DELETE", signal: options.signal },
    );
  }

  acknowledgeSessionInterfaceTransitionNotice(
    orgId: string,
    sessionId: string,
    transitionId: string,
    options: RequestOptions = {},
  ): Promise<WorkerOKResponse> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/interface-transition/${encodeURIComponent(transitionId)}/notice-acknowledgement`,
      ),
      { method: "PUT", signal: options.signal },
    );
  }

  /** The folders of a project, or of every project the caller sees. */
  listSessionFolders(orgId: string, projectId?: string, options: RequestOptions = {}): Promise<SessionFolderList> {
    const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
    return this.request(this.orgPath(orgId, `/session-folders${query}`), options);
  }

  createSessionFolder(orgId: string, projectId: string, input: CreateSessionFolderInput, options: RequestOptions = {}): Promise<SessionFolderCreated> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/session-folders`), {
      method: "POST", body: input, signal: options.signal,
    });
  }

  /** Moves sessions into a folder, or out of their folders without a folderId. */
  assignSessionFolder(orgId: string, projectId: string, input: AssignSessionFolderInput, options: RequestOptions = {}): Promise<void> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/session-folders/assign`), {
      method: "POST", body: input, signal: options.signal,
    });
  }

  renameSessionFolder(orgId: string, projectId: string, folderId: string, name: string, options: RequestOptions = {}): Promise<SessionFolderResult> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/session-folders/${encodeURIComponent(folderId)}`), {
      method: "PATCH", body: { name }, signal: options.signal,
    });
  }

  deleteSessionFolder(orgId: string, projectId: string, folderId: string, options: RequestOptions = {}): Promise<void> {
    return this.request(this.orgPath(orgId, `/projects/${encodeURIComponent(projectId)}/session-folders/${encodeURIComponent(folderId)}`), {
      method: "DELETE", signal: options.signal,
    });
  }

  createSession(
    orgId: string,
    input: CreateSessionInput,
    options: IdempotentRequestOptions,
  ): Promise<{ session: Session }> {
    return this.request(this.orgPath(orgId, "/sessions"), {
      method: "POST",
      body: input,
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    });
  }

  deleteSession(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<DeleteSessionResponse> {
    return this.request(
      this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}`),
      { method: "DELETE", signal: options.signal },
    );
  }

  /** Renames a session for everyone who sees it. */
  updateSession(
    orgId: string,
    sessionId: string,
    input: UpdateSessionInput,
    options: RequestOptions = {},
  ): Promise<{ session: Session }> {
    return this.request(
      this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}`),
      { method: "PATCH", body: input, signal: options.signal },
    );
  }

  /** Pins or unpins a session in the caller's own sidebar. */
  setSessionPinned(
    orgId: string,
    sessionId: string,
    pinned: boolean,
    options: RequestOptions = {},
  ): Promise<SessionPinResponse> {
    return this.request(
      this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/pin`),
      { method: pinned ? "POST" : "DELETE", signal: options.signal },
    );
  }

  /** Records how far the caller has read a session's chat, for all their devices. */
  markSessionRead(
    orgId: string,
    sessionId: string,
    upTo: string,
    options: RequestOptions = {},
  ): Promise<SessionReadResponse> {
    return this.request(
      this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/read`),
      { method: "POST", body: { upTo }, signal: options.signal },
    );
  }

  /**
   * Turns on or off whether the turn the session's coding agent stopped on at
   * its own usage limit runs again on its own at the reset.
   */
  setSessionAgentUsageLimitAutoResume(
    orgId: string,
    sessionId: string,
    turnId: string,
    enabled: boolean,
    options: RequestOptions = {},
  ): Promise<SessionAgentUsageLimitResponse> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/agent-usage-limit/auto-resume`,
      ),
      { method: "PUT", body: { turnId, enabled }, signal: options.signal },
    );
  }

  /** Runs the turn the session's coding agent stopped on at its usage limit again now. */
  resumeSessionAgentUsageLimit(
    orgId: string,
    sessionId: string,
    turnId: string,
    options: RequestOptions = {},
  ): Promise<SessionAgentUsageLimitResponse> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/agent-usage-limit/resume`,
      ),
      { method: "POST", body: { turnId }, signal: options.signal },
    );
  }

  listSessionPullRequests(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<SessionPullRequests> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/pull-requests`,
      ),
      options,
    );
  }

  getSessionReviewState(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<SessionReviewState> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/reviews`,
      ),
      options,
    );
  }

  sendMessage(
    orgId: string,
    sessionId: string,
    message: string | ChatMessageInput,
    options: IdempotentRequestOptions,
  ): Promise<{ event: UserMessageEvent }> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/messages`,
      ),
      {
        method: "POST",
        body: typeof message === "string" ? { text: message } : message,
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    );
  }

  sendSessionReviewToWorker(
    orgId: string,
    sessionId: string,
    reviewRunId: string,
    options: IdempotentRequestOptions,
  ): Promise<{ event: UserMessageEvent }> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/reviews/${encodeURIComponent(reviewRunId)}/send`,
      ),
      {
        method: "POST",
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    );
  }

  listChatModels(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<ChatModelsResponse> {
    return this.request(
      this.orgPath(orgId, `/sessions/${encodeURIComponent(sessionId)}/chat-models`),
      options,
    );
  }

  cancelTurn(
    orgId: string,
    sessionId: string,
    turnId: string,
    options: IdempotentRequestOptions,
  ): Promise<WorkerOKResponse> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/cancel`,
      ),
      {
        method: "POST",
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    );
  }

  steerTurn(
    orgId: string,
    sessionId: string,
    turnId: string,
    message: string | SteerTurnInput,
    options: IdempotentRequestOptions,
  ): Promise<{ event: TurnSteeredEvent }> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/steer`,
      ),
      {
        method: "POST",
        body: typeof message === "string" ? { text: message } : message,
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    );
  }

  /**
   * Replace a queued message's text and files before the agent starts on it
   * (offered when offering.features lists queued-edit). 409 TURN_NOT_QUEUED
   * once the agent took it.
   */
  editQueuedMessage(
    orgId: string,
    sessionId: string,
    turnId: string,
    message: EditQueuedMessageInput,
    options: RequestOptions = {},
  ): Promise<{ event: UserMessageEditedEvent }> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/edit`,
      ),
      {
        method: "POST",
        body: message,
        signal: options.signal,
      },
    );
  }

  /**
   * Take back a message whose turn is still queued (offered when
   * offering.features lists queued-delete). Unlike cancelTurn it never stops a
   * turn that left the queue: 409 TURN_NOT_QUEUED once the agent took it,
   * 409 ALREADY_STEERED once the agent took it as a steer. While the worker is
   * taking the message as a steer it answers pending, and the steer's outcome
   * decides (chat.turn_interrupted deleted, or chat.turn_steered with
   * deleteRequested).
   */
  deleteQueuedMessage(
    orgId: string,
    sessionId: string,
    turnId: string,
    options: RequestOptions = {},
  ): Promise<WorkerOKResponse & { pending?: boolean }> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/delete`,
      ),
      {
        method: "POST",
        signal: options.signal,
      },
    );
  }

  /**
   * Steer a message whose turn is still queued into the running turn
   * (offered when offering.features lists queued-steer). Answers the steer
   * request; the message leaves the queue on chat.turn_steered and stays
   * queued on chat.turn_steer_failed. 409 TURN_NOT_QUEUED once the agent took
   * it, TURN_NOT_STEERABLE when no running turn can take guidance.
   */
  steerQueuedMessage(
    orgId: string,
    sessionId: string,
    turnId: string,
    options: IdempotentRequestOptions & { composerEpoch?: number },
  ): Promise<{ event: TurnSteerRequestedEvent }> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/steer-queued`,
      ),
      {
        method: "POST",
        body: options.composerEpoch !== undefined ? { composerEpoch: options.composerEpoch } : {},
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    );
  }

  decideChatApproval(
    orgId: string,
    sessionId: string,
    requestId: string,
    decision: string | ChatApprovalDecisionInput,
    options: RequestOptions = {},
  ): Promise<WorkerOKResponse> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(requestId)}/decide`,
      ),
      {
        method: "POST",
        body: typeof decision === "string" ? { decisionId: decision } : decision,
        signal: options.signal,
      },
    );
  }

  resolveChatInput(
    orgId: string,
    sessionId: string,
    requestId: string,
    answer: ChatInputResolveInput,
    options: RequestOptions = {},
  ): Promise<WorkerOKResponse> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/inputs/${encodeURIComponent(requestId)}/resolve`,
      ),
      { method: "POST", body: answer, signal: options.signal },
    );
  }

  replayEvents(
    orgId: string,
    sessionId: string,
    options: EventReplayOptions = {},
  ): Promise<ClientEventPage> {
    const path = this.orgPath(
      orgId,
      `/sessions/${encodeURIComponent(sessionId)}/chat-events`,
    );
    return this.request(
      this.withQuery(path, {
        after: options.after ?? 0,
        limit: options.limit,
      }),
      { signal: options.signal },
    );
  }

  async *streamEvents(
    orgId: string,
    sessionId: string,
    options: Omit<EventReplayOptions, "limit"> = {},
  ): AsyncGenerator<ClientEvent, void, void> {
    const endpoint = this.orgPath(
      orgId,
      `/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    let after = options.after ?? 0;
    let retryAttempt = 0;

    while (!options.signal?.aborted) {
      let receivedEvent = false;
      try {
        const path = this.withQuery(endpoint, { after });
        const response = await this.authorizedFetch(path, {
          headers: { Accept: "text/event-stream" },
          signal: options.signal,
        });
        await this.throwIfError(response);
        if (!response.body) {
          throw this.invalidResponse(
            response.status,
            "Cloud event stream returned no response body.",
          );
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          while (!options.signal?.aborted) {
            const { done, value } = await reader.read();
            buffer += decoder.decode(value, { stream: !done });
            buffer = buffer.replaceAll("\r\n", "\n");

            let boundary = buffer.indexOf("\n\n");
            while (boundary >= 0) {
              const event = parseSSEBlock(buffer.slice(0, boundary));
              buffer = buffer.slice(boundary + 2);
              if (event && event.sequence > after) {
                after = event.sequence;
                receivedEvent = true;
                yield event;
              }
              boundary = buffer.indexOf("\n\n");
            }

            if (done) {
              const event = parseSSEBlock(buffer);
              if (event && event.sequence > after) {
                after = event.sequence;
                receivedEvent = true;
                yield event;
              }
              break;
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      } catch (error) {
        if (options.signal?.aborted) return;
        if (!isRetryableStreamError(error)) throw error;
      }

      if (options.signal?.aborted) return;
      retryAttempt = receivedEvent ? 0 : retryAttempt + 1;
      await waitForRetry(retryAttempt, options.signal);
    }
  }

  createTerminalTicket(
    orgId: string,
    sessionId: string,
    kind: TerminalKind = "workspace",
    options: RequestOptions & { terminalId?: string } = {},
  ): Promise<TerminalTicket> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/terminal-ticket`,
      ),
      { method: "POST", body: { kind, terminalId: options.terminalId }, signal: options.signal },
    );
  }

  terminalUrl(
    ticket: string,
    options: { after?: number; kind?: TerminalKind; terminalId?: string } = {},
  ): string {
    const url = new URL(`${this.baseUrl}/api/cloud/v1/terminal`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("ticket", ticket);
    url.searchParams.set("after", String(options.after ?? 0));
    url.searchParams.set("kind", options.kind ?? "workspace");
    if (options.terminalId) url.searchParams.set("terminalId", options.terminalId);
    return url.toString();
  }

  listWorkspaceFiles(
    orgId: string,
    sessionId: string,
    path = "",
    options: PaginationOptions = {},
  ): Promise<WorkspaceEntryPage> {
    const endpoint = this.orgPath(
      orgId,
      `/sessions/${encodeURIComponent(sessionId)}/workspace/files`,
    );
    return this.request(
      this.withQuery(endpoint, {
        path,
        cursor: options.cursor,
        limit: options.limit,
      }),
      { signal: options.signal },
    );
  }

  readWorkspaceFile(
    orgId: string,
    sessionId: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<WorkspaceFile> {
    const endpoint = this.orgPath(
      orgId,
      `/sessions/${encodeURIComponent(sessionId)}/workspace/file`,
    );
    return this.request(this.withQuery(endpoint, { path }), options);
  }

  readWorkspaceDiffFile(
    orgId: string,
    sessionId: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<WorkspaceDiffFileDetail> {
    const endpoint = this.orgPath(
      orgId,
      `/sessions/${encodeURIComponent(sessionId)}/workspace/file/diff`,
    );
    return this.request(this.withQuery(endpoint, { path }), options);
  }

  writeWorkspaceFile(
    orgId: string,
    sessionId: string,
    input: WorkspaceFileWriteInput,
    options: RequestOptions = {},
  ): Promise<WorkspaceFile> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/workspace/file`,
      ),
      { ...options, method: "PUT", body: input },
    );
  }

  getWorkspaceDiff(
    orgId: string,
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<WorkspaceDiff> {
    return this.request(
      this.orgPath(
        orgId,
        `/sessions/${encodeURIComponent(sessionId)}/workspace/diff`,
      ),
      options,
    );
  }

  async listProviderConnections(
    orgId: string,
    options: RequestOptions = {},
  ): Promise<RedactedProviderConnection[]> {
    const response = await this.request<{
      providerConnections: RedactedProviderConnection[];
    }>(this.orgPath(orgId, "/provider-connections"), options);
    return response.providerConnections;
  }

  listUserAgentModels(
    orgId: string,
    provider: "claude-code" | "codex" | "cursor" | "opencode" | "agy" | "grok",
    options: RequestOptions = {},
  ): Promise<ChatModelsResponse> {
    return this.request(
      this.orgPath(orgId, `/providers/${encodeURIComponent(provider)}/models`),
      options,
    );
  }

  putAgentProviderConnection(
    orgId: string,
    provider: "claude-code" | "codex" | "cursor" | "opencode" | "agy" | "grok",
    input: PutAgentProviderConnectionInput,
    options: RequestOptions = {},
  ): Promise<{ providerConnection: RedactedProviderConnection }> {
    return this.request(
      this.orgPath(
        orgId,
        `/provider-connections/agents/${encodeURIComponent(provider)}`,
      ),
      {
        method: "PUT",
        body: input,
        signal: options.signal,
      },
    );
  }

  async deleteAgentProviderConnection(
    orgId: string,
    provider: "claude-code" | "codex" | "cursor" | "opencode" | "agy" | "grok",
    options: RequestOptions = {},
  ): Promise<void> {
    const response = await this.authorizedFetch(
      this.orgPath(
        orgId,
        `/provider-connections/agents/${encodeURIComponent(provider)}`,
      ),
      {
        method: "DELETE",
        headers: new Headers({ Accept: "application/json" }),
        signal: options.signal,
      },
    );
    await this.throwIfError(response);
  }

  /** The compute providers the organization may connect its own account of (bring-your-own compute). */
  async listComputeProviders(
    orgId: string,
    options: RequestOptions = {},
  ): Promise<ComputeProviderList["providers"]> {
    const response = await this.request<ComputeProviderList>(
      this.orgPath(orgId, "/compute/providers"),
      options,
    );
    return response.providers;
  }

  /** The organization's own compute connections, without their secrets. */
  async listComputeConnections(
    orgId: string,
    options: RequestOptions = {},
  ): Promise<ComputeConnection[]> {
    const response = await this.request<ComputeConnectionList>(
      this.orgPath(orgId, "/compute/connections"),
      options,
    );
    return response.connections;
  }

  /** One of the organization's compute connections, without its secrets. */
  getComputeConnection(
    orgId: string,
    connectionId: string,
    options: RequestOptions = {},
  ): Promise<ComputeConnection> {
    return this.request(
      this.orgPath(orgId, `/compute/connections/${encodeURIComponent(connectionId)}`),
      options,
    );
  }

  /** Connects a compute account. The secrets are sent once and never returned. */
  createComputeConnection(
    orgId: string,
    input: CreateComputeConnectionInput,
    options: RequestOptions = {},
  ): Promise<ComputeConnection> {
    return this.request(this.orgPath(orgId, "/compute/connections"), {
      method: "POST",
      body: input,
      cache: "no-store",
      signal: options.signal,
    });
  }

  /** Renames a connection, changes its config or rotates its secrets. */
  updateComputeConnection(
    orgId: string,
    connectionId: string,
    input: UpdateComputeConnectionInput,
    options: RequestOptions = {},
  ): Promise<ComputeConnection> {
    return this.request(
      this.orgPath(orgId, `/compute/connections/${encodeURIComponent(connectionId)}`),
      { method: "PATCH", body: input, cache: "no-store", signal: options.signal },
    );
  }

  /** Removes a connection; refused (connection_in_use) while sessions run on it. */
  async deleteComputeConnection(
    orgId: string,
    connectionId: string,
    options: RequestOptions & { force?: boolean } = {},
  ): Promise<void> {
    await this.request<unknown>(
      this.withQuery(
        this.orgPath(orgId, `/compute/connections/${encodeURIComponent(connectionId)}`),
        { force: options.force ? "true" : undefined },
      ),
      { method: "DELETE", signal: options.signal },
    );
  }

  /** Checks the connection with one read-only provider call. */
  validateComputeConnection(
    orgId: string,
    connectionId: string,
    options: RequestOptions = {},
  ): Promise<ComputeConnection> {
    return this.request(
      this.orgPath(orgId, `/compute/connections/${encodeURIComponent(connectionId)}/validate`),
      { method: "POST", signal: options.signal },
    );
  }

  /** Starts preparing the account (AO's base image in it); runs in the background. */
  prepareComputeConnection(
    orgId: string,
    connectionId: string,
    options: RequestOptions = {},
  ): Promise<ComputeConnection> {
    return this.request(
      this.orgPath(orgId, `/compute/connections/${encodeURIComponent(connectionId)}/prepare`),
      { method: "POST", signal: options.signal },
    );
  }

  private orgPath(orgId: string, path: string): string {
    return `/api/cloud/v1/orgs/${encodeURIComponent(orgId)}${path}`;
  }

  private withQuery(
    path: string,
    values: Record<string, string | number | undefined>,
  ): string {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) query.set(key, String(value));
    }
    const encoded = query.toString();
    return encoded ? `${path}?${encoded}` : path;
  }

  private async request<T>(
    path: string,
    options: JSONRequestOptions = {},
  ): Promise<T> {
    const headers = new Headers({ Accept: "application/json" });
    if (options.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    if (options.idempotencyKey !== undefined) {
      headers.set(
        "Idempotency-Key",
        validateIdempotencyKey(options.idempotencyKey),
      );
    }
    if (options.ifMatch !== undefined) headers.set("If-Match", options.ifMatch);

    const response = await this.authorizedFetch(path, {
      method: options.method ?? "GET",
      headers,
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      ...(options.cache === undefined ? {} : { cache: options.cache }),
      signal: options.signal,
    });
    await this.throwIfError(response);
    if (response.status === 204) return undefined as T;

    try {
      return (await response.json()) as T;
    } catch {
      throw this.invalidResponse(
        response.status,
        "Cloud API returned an invalid JSON response.",
      );
    }
  }

  private async authorizedFetch(
    path: string,
    init: RequestInit,
  ): Promise<Response> {
    const token = (await this.getAccessToken())?.trim();
    if (!token) {
      throw new CloudApiError(401, {
        error: "Unauthorized",
        code: "AUTH_REQUIRED",
        message: "A Cloud API access token is required.",
        requestId: "",
      });
    }

    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return this.fetch(`${this.baseUrl}${path}`, { ...init, headers });
  }

  private async throwIfError(response: Response): Promise<void> {
    if (response.ok) return;

    let value: unknown;
    try {
      value = await response.json();
    } catch {
      value = undefined;
    }
    const envelope = toErrorEnvelope(response, value);
    throw new CloudApiError(response.status, envelope);
  }

  private invalidResponse(status: number, message: string): CloudApiError {
    return new CloudApiError(status, {
      error: "Invalid Response",
      code: "INVALID_RESPONSE",
      message,
      requestId: "",
    });
  }
}

export function createCloudClient(config: CloudClientConfig): CloudClient {
  return new CloudClient(config);
}

export class WorkerClient {
  readonly baseUrl: string;

  private readonly getWorkerToken: WorkerClientConfig["getWorkerToken"];
  private readonly fetch: typeof globalThis.fetch;

  constructor(config: WorkerClientConfig) {
    const baseUrl = new URL(config.baseUrl);
    if (baseUrl.search || baseUrl.hash) {
      throw new TypeError("Cloud API baseUrl must not contain a query or fragment.");
    }
    this.baseUrl = baseUrl.toString().replace(/\/+$/, "");
    this.getWorkerToken = config.getWorkerToken;
    this.fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
  }

  bootstrap(
    input: WorkerBootstrapInput,
    options: RequestOptions = {},
  ): Promise<WorkerBootstrapResponse> {
    return this.unauthenticatedRequest("/api/cloud/v1/worker/bootstrap", {
      method: "POST",
      body: input,
      cache: "no-store",
      signal: options.signal,
    });
  }

  heartbeat(
    input: WorkerHeartbeatInput,
    options: RequestOptions = {},
  ): Promise<WorkerHeartbeatResponse> {
    return this.request("/api/cloud/v1/worker/heartbeat", {
      method: "POST",
      body: input,
      cache: "no-store",
      signal: options.signal,
    });
  }

  publishEvent(
    input: WorkerEventInput,
    options: RequestOptions = {},
  ): Promise<WorkerOKResponse> {
    return this.request("/api/cloud/v1/worker/events", {
      method: "POST",
      body: input,
      signal: options.signal,
    });
  }

  async claimTurn(options: RequestOptions = {}): Promise<WorkerTurn | null> {
    const response = await this.request<{ turn: WorkerTurn | null }>(
      "/api/cloud/v1/worker/turns/claim",
      { method: "POST", body: {}, signal: options.signal },
    );
    return response.turn;
  }

  getTurnCancellation(
    turnId: string,
    attempt: number,
    options: RequestOptions = {},
  ): Promise<WorkerCancellationResponse> {
    const query = new URLSearchParams({ attempt: String(attempt) });
    return this.request(
      `/api/cloud/v1/worker/turns/${encodeURIComponent(turnId)}/cancellation?${query.toString()}`,
      { signal: options.signal },
    );
  }

  completeTurn(
    turnId: string,
    input: WorkerCompleteTurnInput,
    options: RequestOptions = {},
  ): Promise<WorkerFinishTurnResponse> {
    return this.request(
      `/api/cloud/v1/worker/turns/${encodeURIComponent(turnId)}/complete`,
      { method: "POST", body: input, signal: options.signal },
    );
  }

  failTurn(
    turnId: string,
    input: WorkerFailTurnInput,
    options: RequestOptions = {},
  ): Promise<WorkerFinishTurnResponse> {
    return this.request(
      `/api/cloud/v1/worker/turns/${encodeURIComponent(turnId)}/fail`,
      { method: "POST", body: input, signal: options.signal },
    );
  }

  getCredential(
    options: RequestOptions = {},
  ): Promise<WorkerCredentialResponse> {
    return this.request("/api/cloud/v1/worker/credential", {
      cache: "no-store",
      signal: options.signal,
    });
  }

  getReviewerCredential(reviewRunId: string, options: RequestOptions = {}): Promise<WorkerCredentialResponse> {
    return this.request(`/api/cloud/v1/worker/credential?reviewRunId=${encodeURIComponent(reviewRunId)}`, {
      cache: "no-store", signal: options.signal,
    });
  }

  createCheckoutGrant(
    options: RequestOptions = {},
  ): Promise<WorkerCheckoutGrantResponse> {
    return this.request("/api/cloud/v1/worker/checkout-grant", {
      method: "POST",
      cache: "no-store",
      signal: options.signal,
    });
  }

  listChildren(
    options: PaginationOptions = {},
  ): Promise<SessionPage> {
    const query = new URLSearchParams();
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return this.request(`/api/cloud/v1/worker/children${suffix}`, {
      signal: options.signal,
    });
  }

  createChild(
    input: CreateWorkerChildInput,
    options: IdempotentRequestOptions,
  ): Promise<{ session: Session }> {
    return this.request("/api/cloud/v1/worker/children", {
      method: "POST",
      body: input,
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    });
  }

  sendChildMessage(
    sessionId: string,
    text: string,
    options: IdempotentRequestOptions,
  ): Promise<{ event: UserMessageEvent }> {
    return this.request(
      `/api/cloud/v1/worker/children/${encodeURIComponent(sessionId)}/messages`,
      {
        method: "POST",
        body: { text },
        idempotencyKey: options.idempotencyKey,
        signal: options.signal,
      },
    );
  }

  deleteChild(
    sessionId: string,
    options: RequestOptions = {},
  ): Promise<DeleteSessionResponse> {
    return this.request(
      `/api/cloud/v1/worker/children/${encodeURIComponent(sessionId)}`,
      { method: "DELETE", signal: options.signal },
    );
  }

  async claimTransport(
    options: RequestOptions = {},
  ): Promise<WorkerTransportRequest | null> {
    const response = await this.request<{
      request: WorkerTransportRequest | null;
    }>("/api/cloud/v1/worker/transport/claim", {
      method: "POST",
      body: {},
      signal: options.signal,
    });
    return response.request;
  }

  completeTransport(
    requestId: string,
    input: WorkerCompleteTransportInput,
    options: RequestOptions = {},
  ): Promise<WorkerOKResponse> {
    return this.request(
      `/api/cloud/v1/worker/transport/${encodeURIComponent(requestId)}/complete`,
      { method: "POST", body: input, signal: options.signal },
    );
  }

  failTransport(
    requestId: string,
    input: WorkerFailTransportInput,
    options: RequestOptions = {},
  ): Promise<WorkerOKResponse> {
    return this.request(
      `/api/cloud/v1/worker/transport/${encodeURIComponent(requestId)}/fail`,
      { method: "POST", body: input, signal: options.signal },
    );
  }

  ensureAgentTerminal(
    options: RequestOptions = {},
  ): Promise<WorkerAgentTerminalResponse> {
    return this.request("/api/cloud/v1/worker/terminals/agent", {
      method: "POST",
      body: {},
      signal: options.signal,
    });
  }

  publishTerminalOutput(
    terminalId: string,
    input: WorkerTerminalOutputInput,
    options: RequestOptions = {},
  ): Promise<WorkerTerminalOutputResponse> {
    return this.request(
      `/api/cloud/v1/worker/terminals/${encodeURIComponent(terminalId)}/output`,
      { method: "POST", body: input, signal: options.signal },
    );
  }

  publishTerminalExit(
    terminalId: string,
    input: WorkerTerminalExitInput,
    options: RequestOptions = {},
  ): Promise<WorkerOKResponse> {
    return this.request(
      `/api/cloud/v1/worker/terminals/${encodeURIComponent(terminalId)}/exit`,
      { method: "POST", body: input, signal: options.signal },
    );
  }

  private async request<T>(
    path: string,
    options: JSONRequestOptions = {},
  ): Promise<T> {
    const headers = new Headers({ Accept: "application/json" });
    if (options.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    if (options.idempotencyKey !== undefined) {
      headers.set(
        "Idempotency-Key",
        validateIdempotencyKey(options.idempotencyKey),
      );
    }
    const response = await this.authorizedFetch(path, {
      method: options.method ?? "GET",
      headers,
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: options.cache,
      signal: options.signal,
    });
    await throwIfErrorResponse(response);
    return readJSONResponse<T>(response);
  }

  private async unauthenticatedRequest<T>(
    path: string,
    options: JSONRequestOptions,
  ): Promise<T> {
    const headers = new Headers({
      Accept: "application/json",
      "Content-Type": "application/json",
    });
    const response = await this.fetch(`${this.baseUrl}${path}`, {
      method: options.method ?? "POST",
      headers,
      body: JSON.stringify(options.body),
      cache: options.cache,
      signal: options.signal,
    });
    await throwIfErrorResponse(response);
    return readJSONResponse<T>(response);
  }

  private async authorizedFetch(
    path: string,
    init: RequestInit,
  ): Promise<Response> {
    const token = (await this.getWorkerToken())?.trim();
    if (!token) {
      throw new CloudApiError(401, {
        error: "Unauthorized",
        code: "WORKER_AUTH_REQUIRED",
        message: "A worker credential is required.",
        requestId: "",
      });
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Worker ${token}`);
    return this.fetch(`${this.baseUrl}${path}`, { ...init, headers });
  }
}

export function createWorkerClient(config: WorkerClientConfig): WorkerClient {
  return new WorkerClient(config);
}

function validateIdempotencyKey(value: string): string {
  const key = value.trim();
  if (!key || key.length > 200) {
    throw new TypeError("idempotencyKey must contain between 1 and 200 characters.");
  }
  return key;
}

function parseSSEBlock(block: string): ClientEvent | undefined {
  const data = block
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  return data ? (JSON.parse(data) as ClientEvent) : undefined;
}

function isRetryableStreamError(error: unknown): boolean {
  if (!(error instanceof CloudApiError)) return true;
  return (
    error.status === 408 ||
    error.status === 425 ||
    error.status === 429 ||
    error.status >= 500
  );
}

async function waitForRetry(
  attempt: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (attempt <= 1 || signal?.aborted) return;
  const base = Math.min(250 * 2 ** Math.min(attempt - 2, 4), 4_000);
  const delay = base + Math.floor(Math.random() * Math.max(1, base / 4));
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timeout = setTimeout(finish, delay);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function toErrorEnvelope(response: Response, value: unknown): ErrorEnvelope {
  const object = isRecord(value) ? value : {};
  return {
    error:
      typeof object.error === "string"
        ? object.error
        : response.statusText || "Request Failed",
    code: typeof object.code === "string" ? object.code : "HTTP_ERROR",
    message:
      typeof object.message === "string"
        ? object.message
        : `Cloud API request failed with status ${response.status}.`,
    requestId:
      typeof object.requestId === "string"
        ? object.requestId
        : response.headers.get("x-request-id") ?? "",
    ...(isRecord(object.details) ? { details: object.details } : {}),
  };
}

async function throwIfErrorResponse(response: Response): Promise<void> {
  if (response.ok) return;
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    value = undefined;
  }
  throw new CloudApiError(response.status, toErrorEnvelope(response, value));
}

async function readJSONResponse<T>(response: Response): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch {
    throw new CloudApiError(response.status, {
      error: "Invalid Response",
      code: "INVALID_RESPONSE",
      message: "Cloud API returned an invalid JSON response.",
      requestId: "",
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function commandRunsPath(sessionId: string): string {
  return `/sessions/${encodeURIComponent(sessionId)}/command-runs`;
}

/** Whose secrets: a project's, by id, or the caller's own. */
export type SecretScope = { projectId: string } | "me";

function secretsPath(scope: SecretScope): string {
  return scope === "me" ? "/me/secrets" : `/projects/${encodeURIComponent(scope.projectId)}/secrets`;
}

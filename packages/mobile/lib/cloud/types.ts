// Wire shapes for the Orchestrator Cloud control plane's user routes (`/api/cloud/v1`).
//
// Mirrors the desktop's renderer client (frontend/src/renderer/lib/cloud-cp/
// types.ts), which is derived from the control plane's handler structs, trimmed
// to what the phone reads. Fields the phone does not use are left out rather
// than guessed; the control plane may send more, and nothing here validates
// responses strictly (its contract lags the server in places).

export type CloudPageInfo = { hasMore: boolean; nextCursor?: string };
export type CloudPage<T> = { items: T[]; page: CloudPageInfo };

// ---- Account ----------------------------------------------------------------

export type CloudUser = { id: string; email: string; displayName: string; authProvider?: string };

export type CloudOffering = {
	providers: string[];
	defaultProvider: string;
	billingMode: "self_serve" | "contract" | "off";
	kind: "b2b" | "b2c" | "both" | "none";
	features: string[];
	customCoder?: boolean;
	artifacts?: boolean;
	/** The largest file a session attachment may be. Present only where the control plane takes attachments. */
	maxAttachmentBytes?: number;
};

export type CloudOrganization = {
	id: string;
	slug: string;
	displayName: string;
	role: string;
	offering?: CloudOffering;
	/** Whose workspace this is: "personal" (one person's own), "team" or "enterprise". Absent on an older control plane. */
	kind?: string;
};

export type CloudMe = {
	user: CloudUser;
	organizations: CloudOrganization[];
	sandboxProviders?: { available: string[]; default: string };
	/** Harnesses that can start in Chat. Absent on an older control plane: everything starts in the terminal. */
	chatHarnesses?: string[];
	/**
	 * Harnesses a running session can switch its agent to (an interface
	 * transition with `targetHarness`). Absent on a control plane that can't.
	 */
	agentSwitchHarnesses?: string[];
	/** The organization the sign-in token maps to. Absent on an older control plane. */
	activeOrganizationId?: string;
	offering?: CloudOffering;
};

// ---- Projects ---------------------------------------------------------------

export type CloudRoleConfig = { agent?: string; agentConfig?: { model?: string; effort?: string; reasoningEffort?: string } };

export type CloudProjectConfig = {
	worker?: CloudRoleConfig;
	orchestrator?: CloudRoleConfig;
	sandboxProvider?: string;
	[key: string]: unknown;
};

export type CloudProject = {
	id: string;
	orgId: string;
	displayName: string;
	repositoryUrl: string;
	defaultBranch: string;
	githubRepositoryId?: string;
	standalone?: boolean;
	/** A standalone agent's own project: its owner's one worker, with no orchestrator. Only its owner lists it. */
	standaloneAgent?: boolean;
	/** An orchestrator made on its own: its owner's, listed only for them. */
	privateOrchestrator?: boolean;
	/** The orchestrator's name, look and objective. Absent from an older control plane. */
	identity?: unknown;
	/** Which orchestrator the project runs, for everyone in it. Absent from an older control plane. */
	orchestratorMode?: "v1" | "v2";
	createdByUserId?: string;
	config: CloudProjectConfig;
	createdAt: string;
	updatedAt: string;
};

/** One of a project's repositories, its main one first. */
export type CloudProjectRepository = { name: string; url: string; fullName?: string; githubRepositoryId?: string };

export type CloudProjectRoutine = {
	id: string;
	name: string;
	scheduleText: string;
	timezone: string;
	paused: boolean;
	lastResult?: string;
	/** Orchestrator's own, for the objective; a client lists only the others. */
	objectiveManaged?: boolean;
};

export type CloudGitHubInstallation = {
	id: string;
	githubInstallationId: string;
	accountLogin: string;
	accountType: string;
	status: string;
	repositorySelection: string;
	syncStatus: string;
	lastSyncedAt?: string;
	lastError?: string;
	createdAt: string;
	updatedAt: string;
	/** The caller's GitHub authorization ended: its repositories return once they authorize again. */
	userAuthorizationRequired?: boolean;
};

export type CloudGitHubRepository = {
	githubRepositoryId: string;
	name: string;
	fullName: string;
	htmlUrl: string;
	defaultBranch: string;
	visibility: string;
	isPrivate: boolean;
	isArchived: boolean;
	access: string;
	grantedAt: string;
	revokedAt?: string;
};

// ---- Sessions ---------------------------------------------------------------

export type CloudSessionKind = "worker" | "orchestrator";
export type CloudInterfaceMode = "chat" | "tui";

export type CloudSessionPullRequest = {
	url: string;
	number: number;
	state: "draft" | "open" | "merged" | "closed";
	ci: string;
	review: string;
	mergeability: string;
	sourceBranch?: string;
	targetBranch?: string;
	updatedAt: string;
};

export type CloudStartupError = { code: string; message: string; at: string; detail?: string };

export type CloudSession = {
	id: string;
	orgId: string;
	projectId: string;
	kind: string;
	/** The automation run that started it, for an AO Cloud automation's session: it is shared only to watch. */
	automationRunId?: string;
	harness: string;
	displayName: string;
	branch: string;
	/** Trust level (read-only | standard | trusted), not the interface. */
	mode: string;
	/** The model the session launched with; empty or absent means the agent's default. */
	model?: string;
	/**
	 * The model the session runs now: its owner's Chat pick, else `model`. The
	 * control plane always sends it, "" for the agent's default; only an older
	 * one leaves it out (read `model` then).
	 */
	currentModel?: string;
	/** The effort its turns run at now: its owner's Chat pick, else the one it launched with. Absent for the model's default. */
	currentReasoningEffort?: string;
	/** The approval mode a turn sent without one runs with, from its project's settings; absent when the session's mode decides it. */
	currentApprovalMode?: CloudApprovalMode;
	interfaceMode: CloudInterfaceMode;
	activityState: string;
	status: string;
	runtimeConnected: boolean;
	sandboxProvider?: string;
	desiredState?: string;
	observedState?: string;
	runtimeState?: string;
	runtimeError?: string;
	startupError?: CloudStartupError;
	isTerminated: boolean;
	prs?: CloudSessionPullRequest[];
	/** The session's own reviewer agent, when it overrides the project's. */
	reviewerHarness?: string;
	autoReviewEnabled?: boolean;
	/** Whether review comments and CI failures go to the agent by themselves. */
	autoInjectReview?: boolean;
	autoInjectCI?: boolean;
	workerEpoch?: number;
	/** Whether the signed-in person pinned it. A pin is one person's. */
	pinned?: boolean;
	pinnedAt?: string;
	/** How far they read its chat on any of their devices; an older control plane sends none. */
	readAt?: string;
	/** Who started it (for a spawned worker, its orchestrator's starter). */
	createdByUserId?: string;
	/** How many artifact files it holds, and when they last changed; absent on an older control plane. */
	artifactCount?: number;
	artifactsUpdatedAt?: string;
	/** The turn its coding agent stopped on at its own usage limit, held with the queue behind it; absent on an older control plane. */
	agentUsageLimit?: CloudAgentUsageLimit;
	/**
	 * Why the control plane paused its sandbox, other than for being idle:
	 * `free_cloud_used` once the organization's free hour is used (its work is
	 * kept, and it resumes on its own once the organization is on a plan).
	 */
	pausedReason?: string;
	createdAt: string;
	updatedAt: string;
};

/** A turn the control plane holds at its agent's usage limit (not the plan's) until it runs again. */
export type CloudAgentUsageLimit = {
	turnId: string;
	heldAt: string;
	/** Absent when the provider did not say, and while accountChanged. */
	resetsAt?: string;
	autoResume: boolean;
	/** The session moved to another account or agent since: Resume, not auto-resume. */
	accountChanged?: boolean;
	resumeError?: string;
};

// ---- Pull requests and AO reviews (the control plane's pull_request_handlers.go)

type CloudReviewCommentLink = { url?: string; reviewId?: string; file?: string; line?: number; body?: string; autoInjectReview: boolean };
type CloudReviewerComments = { reviewerId: string; count: number; links: CloudReviewCommentLink[]; reviewUrl?: string; isBot?: boolean };

/** A session's pull request as GitHub last showed it: the PR page's detail. */
export type CloudPullRequestSummary = {
	url: string;
	htmlUrl?: string;
	number: number;
	title: string;
	state: "draft" | "open" | "merged" | "closed";
	provider: string;
	/** owner/name */
	repository: string;
	author: string;
	sourceBranch: string;
	targetBranch: string;
	headSha: string;
	additions: number;
	deletions: number;
	changedFiles: number;
	ci: { state: "unknown" | "pending" | "passing" | "failing"; failingChecks: { name: string; status: string; conclusion: string; url?: string }[] };
	review: {
		decision: "none" | "approved" | "changes_requested" | "review_required";
		hasUnresolvedHumanComments: boolean;
		unresolvedBy: CloudReviewerComments[];
		resolvedBy?: CloudReviewerComments[];
		reviews?: { reviewerId: string; verdict: "none" | "approved" | "changes_requested" | "review_required"; body?: string; reviewUrl?: string; submittedAt: string; isBot?: boolean; autoInjectReview: boolean }[];
	};
	mergeability: { state: "unknown" | "mergeable" | "conflicting" | "blocked" | "unstable"; reasons: string[]; pullRequestUrl?: string; conflictFiles?: { path: string; url?: string }[] };
	updatedAt?: string;
};

export type CloudSessionPullRequests = { sessionId: string; pullRequests: CloudPullRequestSummary[] };

export type CloudReviewRun = {
	id: string;
	reviewId: string;
	sessionId: string;
	batchId: string;
	harness: string;
	triggerSource: "manual" | "auto";
	pullRequestUrl: string;
	targetSha: string;
	status: "running" | "complete" | "delivered" | "failed" | "cancelled";
	verdict: "" | "approved" | "changes_requested";
	body: string;
	providerReviewId: string;
	reviewerTerminalId?: string;
	/** "chat" for a review that runs as a Chat conversation. */
	interfaceMode?: "chat";
	createdAt: string;
	deliveredAt?: string;
	autoInjectReview: boolean;
};

export type CloudPRReviewState = {
	pullRequestUrl: string;
	pullRequestNumber: number;
	title: string;
	targetSha: string;
	status: "needs_review" | "running" | "up_to_date" | "changes_requested" | "ineligible";
	latestRun?: CloudReviewRun;
	previousRun?: CloudReviewRun;
};

export type CloudSessionReviewState = {
	sessionId: string;
	reviewerHandleId?: string;
	reviewerHarness?: string;
	availableReviewerHarnesses?: string[];
	reviews: CloudPRReviewState[];
	runs: CloudReviewRun[];
	/** The reviewer conversation: the newest review that runs in Chat. */
	reviewerSurface?: { mode: "chat"; reviewId: string; harness: string };
};

/** The session settings PATCH /preferences changes; only the fields sent change. */
export type CloudSessionPreferences = {
	reviewerHarness?: string;
	autoReviewEnabled?: boolean;
	autoInjectCI?: boolean;
	autoInjectReview?: boolean;
};

// ---- The session's workspace (the control plane's workspace_review_handlers.go)

export type CloudWorkspaceStatus = "unmodified" | "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked";
export type CloudWorkspaceScope = "combined" | "committed" | "staged" | "unstaged" | "untracked";

export type CloudWorkspaceFileSummary = {
	path: string;
	previousPath?: string;
	status: CloudWorkspaceStatus;
	additions: number;
	deletions: number;
	size: number;
	binary: boolean;
	editable?: boolean;
	fileFingerprint?: string;
};

export type CloudWorkspaceReview = {
	workspaceVersion: string;
	compareBaseRef?: string;
	compareMode?: "base" | "head_fallback";
	files: CloudWorkspaceFileSummary[];
	truncated: boolean;
	sections?: Partial<Record<"committed" | "staged" | "unstaged" | "untracked", CloudWorkspaceFileSummary[]>>;
	summary: { files: number; additions: number; deletions: number };
	ahead?: number;
	behind?: number;
};

export type CloudWorkspaceFile = CloudWorkspaceFileSummary & {
	deleted: boolean;
	imageMediaType?: string;
	content: string;
	contentTruncated: boolean;
	diff: string;
	diffTruncated: boolean;
	workspaceVersion: string;
};

export type CloudWorkspaceTree = {
	path: string;
	entries: { name: string; path: string; type: "file" | "dir"; status?: CloudWorkspaceStatus; hasChanges?: boolean; size?: number; binary?: boolean }[];
	truncated: boolean;
};

export type CloudWorkspaceSearch = {
	query: string;
	results: { path: string; status: CloudWorkspaceStatus; size: number; binary: boolean }[];
	nextCursor?: string;
	truncated: boolean;
};

/** One side of a file at a version: its text, or base64 for a binary file. */
export type CloudWorkspaceRevision = {
	path: string;
	side: "before" | "after";
	workspaceVersion: string;
	mediaType?: string;
	encoding?: string;
	size: number;
	exists: boolean;
	binary: boolean;
	truncated: boolean;
	content: string;
};

// ---- Artifacts (the control plane's artifact_handlers.go)

/** `registered`: the agent listed it as a deliverable (`ao artifact add`), which decides what the gallery shows. */
export type CloudArtifact = { path: string; name: string; kind: "html" | "markdown" | "file"; contentType?: string; size: number; sha256?: string; updatedAt: string; registered?: boolean };

/**
 * One of the person's public links to a file (contract: ArtifactShare). It
 * names the file only by its name and the sha256 it was published at: Cloud
 * keeps no record of which session's file a link came from.
 */
export type CloudArtifactShare = {
	id: string;
	name: string;
	sha256: string;
	/** Where the file is served. */
	contentUrl: string;
	/** The public page that shows it; absent where Cloud has no viewer (share contentUrl). */
	viewerUrl?: string;
	/** A revoked link serves nothing. */
	revokedAt?: string;
	size?: number;
	updatedAt?: string;
	/** Who the link opens for; absent on a control plane without private links (anyone). */
	access?: CloudArtifactShareAccess;
	/** How many people it is shared with. */
	grantCount?: number;
};

/** restricted: only its owner and the people it is shared with, signed in; anyone: everyone with the link. */
export type CloudArtifactShareAccess = "restricted" | "anyone";

/** The person's links, and how many their plan allows. */
export type CloudArtifactShareList = {
	shares: CloudArtifactShare[];
	limit: number;
	used: number;
	unlimited?: boolean;
	/** Links may be private: the viewer has sign-in. */
	privateLinks?: boolean;
};

/** An upload started for a link's file, or one file an HTML page uses (contract: ArtifactShareUpload). */
export type CloudArtifactShareUpload = { uploadToken: string; expiresAt: string; partSize: number; partCount: number };

/** Where to PUT one part (contract: ArtifactSharePresignedParts). */
export type CloudArtifactSharePresignedPart = { partNumber: number; method: string; url: string; headers: Record<string, string>; size: number };

/** One part sent, for finishing its upload. */
export type CloudArtifactShareCompletedPart = { partNumber: number; sha256: string; etag: string };

/** What publishing did (contract: ArtifactSharePublishResult). */
export type CloudArtifactSharePublishResult = { share: CloudArtifactShare; replaced: boolean };

/** What the control plane did with the files a Cloud session's page listed. */
export type CloudSessionPageFilesResult = { included: number; refusedVideos?: string[]; tooLargeVideos?: string[]; missing?: string[] };

/** A file a Cloud session's page uses: where the link serves it, its path in the session, and the version listed. */
export type CloudSessionShareFile = { path: string; artifactPath: string; sha256: string };

/** A signed prefix the session's artifact files load from with no header, for ten minutes. */
export type CloudArtifactAccess = { filesPrefix: string; expiresAt: string };
/** POST /orgs/{orgId}/sessions/{sessionId}/renders/{renderId}/access: the path that serves one chat render. */
export type CloudRenderAccess = { url: string; expiresAt: string };

/** A file's kept version, as lib/artifactVersions.ts reads it. */
export type CloudArtifactVersionSummary = { version: number; createdAt: string; size: number; source?: string; harness?: string; restoredFrom?: number };

/** A file uploaded to a session for a message to carry. */
export type CloudAttachment = { id: string; fileName: string; contentType: string; size: number; sha256?: string; createdAt?: string };

export type CloudSessionPin = { sessionId: string; pinned: boolean; pinnedAt?: string };

export type CreateCloudSessionInput = {
	projectId: string;
	kind: CloudSessionKind;
	harness: string;
	/** 1-80 characters (the contract's limit; the server allows 100). */
	displayName: string;
	prompt: string;
	model?: string;
	reasoningEffort?: string;
	approvalMode?: CloudApprovalMode;
	interfaceMode?: CloudInterfaceMode;
};

/** A session create's body without projectId and kind: the control plane gives the agent a project of its own. */
export type CreateCloudStandaloneAgentInput = Omit<CreateCloudSessionInput, "projectId" | "kind">;

// ---- Chat -------------------------------------------------------------------

export type { CloudClientEvent } from "../../../shared/cloud/conversation-types";
export type { CloudChatEventsPage } from "../../../shared/cloud/chat-history";

export type CloudApprovalMode = "default" | "accept-edits" | "auto" | "bypass-permissions";

export type CloudSendMessageInput = {
	/** May be empty when the message carries files. */
	text: string;
	/** Files uploaded to the session (at most ten); the worker places them in the workspace first. */
	attachmentIds?: string[];
	model?: string;
	reasoningEffort?: string;
	/** Runs the turn on the model's faster tier; sent only for a model with supportsFast. */
	fastMode?: boolean;
	mode?: "read-only" | "standard" | "trusted";
	approvalMode?: CloudApprovalMode;
	/** The composer lease's grant, when someone else has the session open (CloudComposerLease). */
	composerEpoch?: number;
	/** Carries on with the turn the person stopped (offering turn-continue). */
	continuation?: boolean;
	/** The organization's other orchestrators the text names (offering mentions.orchestrators). */
	mentions?: { kind: "orchestrator"; projectId: string }[];
};

/** An orchestrator the caller can mention in a Cloud chat. */
export type CloudMentionOrchestrator = { projectId: string; name: string; look: string };

/** A session's conversation branches; `hiddenTurnIds` are on the ones not shown. */
export type CloudChatBranches = { activeBranchId: string; hiddenTurnIds: string[] };

export type CloudChatModel = {
	unavailableReason?: string;
	id: string;
	displayName: string;
	description?: string;
	default: boolean;
	efforts?: string[];
	defaultEffort?: string;
	approvalModes?: CloudApprovalMode[];
	supportsFast?: boolean;
};

export type CloudChatModels = {
	unavailableModels?: CloudChatModel[];
	models: CloudChatModel[];
	modes?: string[];
	model?: string;
	reasoningEffort?: string;
	source?: string;
	cliVersion?: string;
	accountListed?: boolean;
	newSessionDefault?: { model: string; reasoningEffort?: string };
};

// ---- Terminal ---------------------------------------------------------------

export type CloudTerminalKind = "agent" | "workspace";
export type CloudTerminalTicket = { ticket: string; expiresIn: number; scopes: string[] };

// ---- Credentials ------------------------------------------------------------

export type CloudProviderConnection = {
	id: string;
	provider: string;
	label: string;
	config: Record<string, unknown>;
	validationState: string;
	validatedAt?: string;
	createdAt: string;
	updatedAt: string;
};

// ---- Billing (GET /orgs/{orgId}/billing) -------------------------------------

/** A plan's limits, from its Stripe product. Session-hours are counted per running session. */
export type CloudPlanLimits = {
	plan: string;
	/** Retired, not shown: no plan limits how many sessions exist. */
	maxActiveSandboxes: number;
	/** Sessions running at once, orchestrators and workers together; 0 on a plan set up before running caps. */
	maxRunningSandboxes?: number;
	/** Retired, not shown: orchestrators take the same running slots as workers. */
	orchestratorSlots: number;
	windowHours: number;
	windowSessionHours: number;
	weeklySessionHours: number;
	manualResetsPerMonth: number;
};

/** Usage against the plan, in session-minutes of running billed sandbox time. */
export type CloudBillingUsage = {
	windowUsedMinutes: number;
	windowLimitMinutes: number;
	windowHours: number;
	windowResetsAt?: string;
	weeklyUsedMinutes: number;
	weeklyLimitMinutes: number;
	weeklyResetsAt?: string;
	manualResetsAllowed: number;
	manualResetsUsed: number;
	manualResetsRenewAt?: string;
	activeOrchestrators: number;
	activeWorkers: number;
	runningOrchestrators: number;
	runningWorkers: number;
};

/**
 * The free first hour of Orchestrator Cloud: a one-time allowance of working
 * minutes per person. A minute counts while one of the organization's cloud
 * sessions has an agent turn running.
 */
export type CloudFreeHour = {
	/** The allowance is configured and this organization's kind can use it. */
	enabled: boolean;
	/** This organization can use free minutes now: not on a plan, and the person hasn't used the allowance elsewhere. */
	eligible: boolean;
	minutesTotal: number;
	minutesUsed: number;
	minutesLeft: number;
	exhausted: boolean;
	/** Free sandboxes pause after this many idle minutes and stop counting. */
	idlePauseMinutes: number;
};

/**
 * The organization's plan. Plans apply only when `enabled` and `billingMode` is
 * self_serve; without an entitled subscription the organization is on Free,
 * which runs no cloud sessions (402 PLAN_REQUIRED) unless its free hour applies
 * (`freeCloud`): it then runs on Starter's limits until the hour is used, and
 * creating or waking a session answers 402 FREE_CLOUD_USED after that.
 */
export type CloudBillingSummary = {
	enabled: boolean;
	billingMode?: "self_serve" | "contract" | "off";
	exempt?: boolean;
	plan: string;
	subscriptionStatus?: string;
	entitled: boolean;
	currentPeriodEnd?: string;
	/** When a plan set to cancel ends and the organization moves to Free. */
	cancelAt?: string;
	limits?: CloudPlanLimits;
	usage?: CloudBillingUsage;
	/** The free first hour; absent when the server has no allowance configured. Read through `freeHourFromSummary`. */
	freeCloud?: CloudFreeHour;
	/** The organization's usage credits; absent from a control plane without them. Read through `cloudCredits`. */
	credits?: CloudCredits;
};

/**
 * The organization's usage credits. One credit is one hour of a running
 * session; amounts in minutes are exact. Credits pay for sessions on the
 * organization's own compute and, with `overflowEnabled`, for running past
 * the plan's usage limits.
 */
export type CloudCredits = {
	/** The control plane meters credits for this organization. */
	enabled: boolean;
	balance: number;
	/** Negative when credits already spent were refunded: new credits pay that off first. */
	balanceMinutes: number;
	pendingMinutes: number;
	/** Sessions keep running, and new ones start, on credits once the plan's limit is reached. */
	overflowEnabled: boolean;
	/** The control plane's own call that the balance is running low. */
	low: boolean;
	nextExpiry?: string;
	nextExpiryMinutes?: number;
};

// ---- Notifications ----------------------------------------------------------

export type CloudNotification = {
	id: string;
	source: "cloud";
	eventId?: string;
	orgId: string;
	projectId?: string;
	sessionId?: string;
	metadata?: Record<string, unknown>;
	type: string;
	title: string;
	body: string;
	status: "unread" | "read";
	resolvedAt?: string;
	createdAt: string;
	updatedAt: string;
};

export type CloudNotificationPage = CloudPage<CloudNotification> & { unreadCount: number; latestSequence: number };

/** A switch of a session between Chat and Terminal UI, as the daemon's (contract: SessionInterfaceTransition). */
export type CloudInterfaceTransition = {
	id: string;
	sessionId: string;
	sourceMode: "chat" | "tui";
	targetMode: "chat" | "tui";
	policy: "drain" | "interrupt";
	phase: "requested" | "preflighting" | "draining" | "source_stopping" | "source_stopped" | "target_starting" | "activating" | "completed" | "failed" | "cancelled" | "recovery_required";
	nativeConversationId?: string;
	/** An agent switch's agents and models; absent on a switch of interface only. */
	sourceHarness?: string;
	targetHarness?: string;
	sourceModel?: string;
	targetModel?: string;
	targetReasoningEffort?: string;
	errorCode?: string;
	errorDetail?: string;
	noticeAcknowledgedAt?: string;
	createdAt: string;
	updatedAt: string;
	completedAt?: string;
};

/** Whether the session can switch now, and the switch under way (contract: SessionInterfaceTransitionStatus). */
export type CloudInterfaceTransitionStatus = {
	supported: boolean;
	targetMode: "chat" | "tui";
	reasonCode?: string;
	reason?: string;
	transition?: CloudInterfaceTransition;
};

// ---- Shared with the caller (share_handlers.go, session_participants_handlers.go)

/** What a share grant lets its holder do: watch, or also write to the agent. */
export type CloudShareRole = "viewer" | "editor";

/** A project or one session of it that someone in another organization shared with the caller. */
export type CloudSharedProject = {
	grant: {
		id: string;
		role: CloudShareRole;
		status: string;
		modeCap?: string;
		deniedCommands: string[];
		redeemedAt: string;
	};
	project: CloudProject;
	/** The caller already belongs to the project's organization: no grant was made. */
	member?: boolean;
	/** Set when one session was shared rather than the whole project. */
	sessionId?: string;
	sessionName?: string;
	sharedByName?: string;
	/** The team this reaches the caller through, when not shared with them directly. */
	viaTeamId?: string;
	viaTeamName?: string;
	/** How the caller got it: from a link, shared directly, or through a team. */
	source?: "link" | "direct" | "team";
};

/** One person in a shared session, with the role the control plane gives them there. */
export type CloudSessionParticipant = {
	userId: string;
	name: string;
	avatarUrl?: string;
	/** "owner" is the session's creator; editor and viewer are share grants. */
	role: "owner" | "member" | "editor" | "viewer";
	/** Whether they have the session open now. */
	present: boolean;
	/** working while they hold the composer, waiting while in line for it. */
	state: "working" | "waiting" | "idle";
};

export type CloudSharedSessionParticipants = {
	sessionId: string;
	participants: CloudSessionParticipant[];
};

// ---- A session's live state (the session.live frames of a live=1 event
// stream) and its composer lease, as the desktop reads them
// (frontend/src/renderer/lib/cloud-cp/types.ts).

/** A person the composer lease names: a display name, never an email. */
export type CloudComposerParticipant = { userId: string; name: string };

/** The holder's draft, read-only for everyone else; cursor is the caret's offset into text. */
export type CloudComposerDraft = { text: string; cursor: number };

/** A shared session's hard lock on talking to its agent: only the holder may send or steer. */
export type CloudComposerLease = {
	/** null while nobody holds the lease. */
	holder: CloudComposerParticipant | null;
	/** Increases with every grant; a holder presents it to send, steer, renew or release. */
	epoch: number;
	/** Everyone waiting for the lease, first in line first. */
	waitlist: CloudComposerParticipant[];
	draft?: CloudComposerDraft | null;
};

/** The answer to every composer request; a refusal is this answer with `granted` false. */
export type CloudComposerAnswer = {
	composer: CloudComposerLease & { expiresInMs: number };
	granted: boolean;
};

/** Someone with the session open right now. */
export type CloudSessionViewer = {
	userId: string;
	name: string;
	avatarUrl?: string;
	/** member: in the session's organization; editor/viewer: a share grant's role. */
	role: "member" | "editor" | "viewer";
};

/** A session's owner-set turn settings; an absent field means the default. */
export type CloudSessionChatSettings = {
	model?: string;
	reasoningEffort?: string;
	/** Sent only when on: a control plane that predates it refuses the field. */
	fastMode?: boolean;
	mode?: "read-only" | "standard" | "trusted";
	approvalMode?: CloudApprovalMode;
};

/** A session.live frame: the session's current live state, replacing the last one. */
export type CloudSessionLive = {
	type: "session.live";
	viewers: CloudSessionViewer[];
	composer: CloudComposerLease;
	/** Whether the reader may take the lease from its holder. */
	canTakeOver: boolean;
	/** The user the stream is authenticated as. */
	you: string;
	/** What the session's turns run with, set by its owner. */
	chatSettings: CloudSessionChatSettings;
	/** Whether the reader owns the session and may change chatSettings. */
	canConfigure: boolean;
	/** Changes whenever a merge request in the project is asked for or decided. */
	mergeRequestsVersion?: string;
	/** How people write together. Absent, the composer lease applies: a terminal session, or an older control plane. */
	collaboration?: CloudCollaboration;
};

/** Everyone who can write in the session sends whenever they like; messages wait their turn in the chat. */
export type CloudCollaboration = {
	/** Whose messages the reader may put into the running turn. */
	steer: "none" | "own" | "any";
	/** Everyone in `viewers`, in the same order. */
	people: CloudCollaborator[];
	/** The reader's own last request for write access, while they can only view. */
	writeRequest?: CloudWriteRequest;
	/** Pending requests, for whoever may decide them. */
	writeRequests?: CloudWriteRequest[];
};

export type CloudCollaborator = {
	userId: string;
	/** Stands for them in this session; a name of the identity palette. */
	color: string;
	canWrite: boolean;
	typing: boolean;
	draft?: "visible" | "hidden";
};

/** What someone is writing now. `revision` moves with every change. */
export type CloudSessionDraft = { userId: string; revision: number; text: string; cursor: number; hidden: boolean };

export type CloudWriteRequest = {
	id: string;
	sessionId: string;
	requestedBy: CloudPersonRef;
	status: "pending" | "approved" | "declined";
	createdAt: string;
	decidedAt?: string;
	canAskAgainAt?: string;
};

/** A person the control plane names. */
export type CloudPersonRef = { userId: string; name: string };

/** A guest's request that a shared project's owner merge a pull request. */
export type CloudMergeRequest = {
	id: string;
	projectId: string;
	sessionId: string;
	sessionName: string;
	pullRequest: { id: string; number: number; url: string; title: string; repository: string };
	requestedBy: CloudPersonRef;
	status: "pending" | "merged" | "rejected";
	decidedBy?: CloudPersonRef;
	decidedAt?: string;
	createdAt: string;
};

// ---- Sharing a session (the owner's side) ----------------------------------
export type CloudShareModeCap = "read-only" | "standard" | "trusted";

/** A share link, as the control plane lists it; its secrets come only in the creation response. */
export type CloudShareLink = {
	id: string;
	orgId: string;
	projectId: string;
	sessionId?: string;
	role: CloudShareRole;
	status: "active" | "revoked";
	accessScope: "anyone" | "restricted";
	recipients: string[];
	interaction: "view" | "interact";
	modeCap?: string;
	deniedCommands: string[];
	expiresAt?: string;
	createdAt: string;
	updatedAt: string;
	/** Only in the creation response, from a control plane without short codes. */
	token?: string;
	url?: string;
	/** Only in the creation response: the link's 22-character code. */
	code?: string;
	/** Only in the creation response, with a code, where the control plane names a public origin: https://<origin>/s/<code>. */
	shortUrl?: string;
	/** How many people hold access because they opened this link. Absent on a control plane that can't remove them on revoke. */
	joinedCount?: number;
};

export type CloudCreateShareLinkRequest = {
	sessionId?: string;
	role?: CloudShareRole;
	accessScope?: "anyone" | "restricted";
	interaction?: "view" | "interact";
	modeCap?: CloudShareModeCap;
	expiresInHours?: number;
};

export type CloudShareSubject = {
	kind: "user" | "email" | "team";
	userId?: string;
	email?: string;
	name?: string;
	teamId?: string;
	teamName?: string;
	memberCount?: number;
	workspaceMember?: boolean;
};

/** One grant in a session's or project's access list. */
export type CloudShareEntry = {
	grantId: string;
	subject: CloudShareSubject;
	scope: "session" | "project";
	sessionId?: string;
	sessionName?: string;
	projectId: string;
	projectName: string;
	role: CloudShareRole;
	modeCap?: CloudShareModeCap;
	deniedCommands: string[];
	source: "link" | "direct" | "team";
	sharedByName?: string;
	createdAt: string;
};

export type CloudShareAccess = {
	/** The session's creator; absent for a whole project. */
	owner?: CloudShareSubject;
	entries: CloudShareEntry[];
};

/** Someone or a team the people field can add. */
export type CloudShareCandidate = {
	kind: "team" | "user";
	teamId?: string;
	name: string;
	email?: string;
	memberCount?: number;
	memberNames?: string[];
	/** A person already in the workspace, who has full access without a share. */
	workspaceMember?: boolean;
};

/** A workspace team, as Cloud answers for one just made. */
export type CloudTeam = {
	id: string;
	name: string;
	/** Everyone in the team, invited emails included. */
	memberCount: number;
};

/** A team and, unused here, its members and shares. */
export type CloudTeamDetail = { team: CloudTeam };

export type CloudCreateShareGrantsRequest = {
	sessionId?: string;
	subjects: Array<{ teamId: string } | { email: string }>;
	role: CloudShareRole;
	modeCap?: CloudShareModeCap;
};

// Typed contracts for the cloud control plane's renderer-facing v0 surface
// (`/api/cloud/v1/*`, WorkOS Bearer auth). Every shape below is derived from
// the Go handler request/response structs in `cloud/internal/httpapi` — do not
// add fields the control plane does not serve. Go `time.Time` fields arrive as
// RFC 3339 strings and are typed as `string` here.

/** Error envelope the control plane writes for every non-2xx response (`transport.go` errorEnvelope). */
export interface CloudCpErrorEnvelope {
	error: string;
	code: string;
	message: string;
	requestId: string;
	details?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Account (`auth_handlers.go`)
// ---------------------------------------------------------------------------

export interface CloudCpUser {
	id: string;
	email: string;
	displayName: string;
	authProvider: string;
}

export interface CloudCpOrganization {
	id: string;
	slug: string;
	displayName: string;
	role: string;
	/** This org's own offering (`/me` organizations[i].offering); absent on an older control plane. */
	offering?: CloudCpOffering;
	/**
	 * Whose workspace this is: "personal" (one person's own), "team" or
	 * "enterprise". Absent on an older control plane.
	 */
	kind?: string;
}

/** Sandbox providers a control plane offers (`/me` sandboxProviders). */
export interface CloudCpSandboxProviders {
	/** Every provider a session may select on this control plane. */
	available: string[];
	/** The org's default provider for a session that does not specify one; may be "". */
	default: string;
}

/**
 * How an organization pays for AO Cloud (`/me` offering.billingMode and
 * `/billing` billingMode): "self_serve" orgs buy plans through Stripe,
 * "contract" orgs are billed outside the app, and "off" means the deployment
 * has no Stripe configured.
 */
export type CloudCpBillingMode = "self_serve" | "contract" | "off";

/**
 * Which product an organization is on, derived from its allowed providers:
 * coder only is "b2b", the Cloud VM only (boat, or freestyle) is "b2c", both is
 * "both", none is "none".
 */
export type CloudCpOfferingKind = "b2b" | "b2c" | "both" | "none";

/** The active organization's effective offering (`/me` offering). */
export interface CloudCpOffering {
	/** Sandbox providers the organization may run sessions on. */
	providers: string[];
	/** The provider a project uses when it does not pick one; "" for no cloud. */
	defaultProvider: string;
	billingMode: CloudCpBillingMode;
	kind: CloudCpOfferingKind;
	/** The org's product features and the deployment's own (attachments); empty when none. */
	features: string[];
	/** The largest file one attachment may be, sent with the attachments feature. */
	maxAttachmentBytes?: number;
	/**
	 * The org holds the coder capability (WorkOS metadata capabilities=coder):
	 * it may connect its own Coder deployment, and its Coder sessions are not
	 * billed. Absent from older control planes.
	 */
	customCoder?: boolean;
	/**
	 * Cloud sessions keep artifact files. When false or absent the artifact
	 * routes do not exist and requestedOutput "artifact" is refused.
	 */
	artifacts?: boolean;
	/**
	 * A Coder session run as the dedicated ao-worker user checks out in the
	 * project's working folder (AO_CLOUD_CODER_WORKER_WORKING_FOLDER). Absent
	 * from older control planes, which is read as off: a working folder then
	 * applies only with the workspace user.
	 */
	coderWorkerWorkingFolder?: boolean;
	/**
	 * When the desktop suggests Orchestrator Cloud, and the Add Project tile's
	 * copy experiment. Every field is optional; absent fields (and an absent
	 * object, from older control planes) take the client defaults.
	 */
	cloudSuggestions?: CloudCpCloudSuggestions;
	/**
	 * The desktop's in-app nudges (lib/nudges): sent only while the
	 * deployment has them on. Absent, no nudge shows.
	 */
	nudges?: CloudCpNudges;
	/**
	 * The compute provider types the org may connect its own account of, sent
	 * with "byo_compute" in features (bring-your-own compute). Absent otherwise.
	 */
	computeProviders?: string[];
	/**
	 * The org's own compute connection that is its default cloud sandbox, or
	 * null when the default is a built-in provider. Absent from a control plane
	 * that cannot make a connection the default.
	 */
	defaultComputeConnectionId?: string | null;
}

/**
 * `offering.nudges`, typed from the cloud contract: every field is optional
 * and a client applies the default named on each one (lib/nudges/config.ts).
 */
export type CloudCpNudges = OfferingNudges;

/** The billing summary's `nudgeSignals`: days with a limit reached and the last cloud session. */
export type CloudCpNudgeSignals = BillingNudgeSignals;

/**
 * `offering.cloudSuggestions`, typed from the cloud contract: every field is
 * optional and a client applies the default named on each one when it is
 * absent (lib/cloud-suggestions/config.ts and lib/cloud-tile-experiment.ts).
 */
export type CloudCpCloudSuggestions = OfferingCloudSuggestions;

/** GET /me */
export interface CloudCpMeResponse {
	user: CloudCpUser;
	organizations: CloudCpOrganization[];
	/**
	 * Present when the control plane reports its providers. A single-provider
	 * deployment lists exactly one available provider (the default).
	 */
	sandboxProviders?: CloudCpSandboxProviders;
	/**
	 * Harnesses a session can start in Chat with, as the local daemon's settings
	 * chatHarnesses. Absent on an older control plane: every harness starts in
	 * the terminal.
	 */
	chatHarnesses?: string[];
	/**
	 * Harnesses a running session can switch its coding agent to (an interface
	 * transition with targetHarness). Absent or empty on a control plane that
	 * cannot switch a session's agent.
	 */
	agentSwitchHarnesses?: string[];
	/**
	 * True when each coding agent can hold several accounts (/me/agent-accounts)
	 * and a session can move to another of them. Absent on an older control
	 * plane: one login per agent (/me/providers).
	 */
	agentAccounts?: boolean;
	/**
	 * The organization the app works in: the one the sign-in token's WorkOS
	 * organization maps to, else organizations[0]. Absent on an older control
	 * plane.
	 */
	activeOrganizationId?: string;
	/**
	 * The offering of the active organization (each org also carries its own). Absent
	 * on a control plane that predates it; the renderer then derives it (see
	 * hooks/useCloudOffering).
	 */
	offering?: CloudCpOffering;
}

// ---------------------------------------------------------------------------
// Organizations and invitations (`org_handlers.go`)
// ---------------------------------------------------------------------------

/** POST /orgs */
export interface CloudCpCreateOrganizationRequest {
	/** Workspace name, 1-80 characters. */
	displayName: string;
}

export interface CloudCpCreateOrganizationResponse {
	organization: CloudCpOrganization;
}

export interface CloudCpInvitation {
	id: string;
	orgId: string;
	email: string;
	invitedByEmail?: string;
	invitedByName?: string;
	role: string;
	status: string;
	expiresAt: string;
	acceptedAt?: string;
	declinedAt?: string;
	revokedAt?: string;
	createdAt: string;
	updatedAt: string;
}

/** GET /invitations */
export interface CloudCpInvitationsResponse {
	invitations: CloudCpInvitation[];
}

/** One active member of an organization (GET /orgs/{orgId}/members). */
export interface CloudCpOrgMember {
	userId: string;
	email: string;
	displayName: string;
	role: string;
	createdAt: string;
}

/** GET /orgs/{orgId}/members: every active member, any member may read it. */
export interface CloudCpOrgMembersResponse {
	members: CloudCpOrgMember[];
}

// ---------------------------------------------------------------------------
// Pagination (`resource_handlers.go` pageInfo / transport.go cursors)
// ---------------------------------------------------------------------------

export interface CloudCpPageInfo {
	hasMore: boolean;
	/** Opaque cursor for the next page; present only when `hasMore` is true. */
	nextCursor?: string;
}

// ---------------------------------------------------------------------------
// Cloud notifications (`notification_handlers.go`)
// ---------------------------------------------------------------------------

export interface CloudCpNotification {
	id: string;
	source: "cloud";
	eventId?: string;
	orgId: string;
	projectId?: string;
	sessionId?: string;
	type: string;
	title: string;
	body: string;
	status: "unread" | "read";
	/** Kind-specific detail; a `mentioned` row's is a CloudCpMentionNotificationMetadata. */
	metadata?: Record<string, unknown>;
	resolvedAt?: string;
	createdAt: string;
	updatedAt: string;
}

/**
 * A `mentioned` notification's metadata: who wrote it, the message's event,
 * the team that named the recipient (when only a team did), and what to show
 * on the row's "session · project · time" line.
 */
export interface CloudCpMentionNotificationMetadata {
	authorUserId?: string;
	authorName?: string;
	/** The session event (the message or steer) that named them. */
	sequence?: number;
	turnId?: string;
	teamId?: string;
	teamName?: string;
	sessionTitle?: string;
	projectName?: string;
	/** The aside the mention is in: the one its message started, or the one whose reply named them. */
	asideId?: string;
	/** Set when a reply in the aside named them. */
	replyId?: string;
}

/**
 * POST /me/notifications/state: marks some of the caller's notifications read.
 * Exactly one target: ids, all, or orgId with sessionId (the session's mentions).
 */
export type CloudCpMyNotificationStateChange =
	| { ids: string[]; read: true }
	| { all: true; read: true }
	| { orgId: string; sessionId: string; read: true };

/** GET/PUT /me/notification-preferences: which notifications alert on the desktop and the phone. */
export interface CloudCpNotificationPreferences {
	/** Someone mentions me. */
	mentions: boolean;
	/** Someone mentions a team I'm in. */
	teamMentions: boolean;
	/** New replies in asides I'm in. Absent from a control plane that predates asides. */
	asideReplies?: boolean;
	/** A V2 orchestrator needs me. This and the next are absent from a control plane that predates them. */
	orchestratorNeedsYou?: boolean;
	/** What a V2 orchestrator's routine told me. */
	orchestratorRoutines?: boolean;
}

/**
 * An `aside_reply` notification's metadata: the aside, its newest reply and
 * who wrote it, the event of the message that started the aside, and what to
 * show on the row's "session · project · time" line.
 */
export interface CloudCpAsideReplyNotificationMetadata {
	asideId?: string;
	replyId?: string;
	authorUserId?: string;
	authorName?: string;
	/** The session event of the message that started the aside. */
	sequence?: number;
	turnId?: string;
	sessionTitle?: string;
	projectName?: string;
}

// ---------------------------------------------------------------------------
// Mentions
// ---------------------------------------------------------------------------

/** A person or team named in a message or steer, as the composer sends it. */
export type CloudCpMentionToken =
	| { kind: "person"; userId: string }
	| { kind: "team"; teamId: string };

/** A mention as a message's or steer's event records it, with the name it had then. */
export interface CloudCpEventMention {
	kind: "person" | "team";
	id: string;
	name: string;
}

export interface CloudCpMentionPerson {
	userId: string;
	name: string;
	/** Has the session open now ("Here now"). */
	present: boolean;
	/** In the session (In this session); false for the workspace's other people who can open it. */
	inSession: boolean;
}

export interface CloudCpMentionTeam {
	teamId: string;
	name: string;
}

/** GET /orgs/{orgId}/sessions/{sessionId}/mention-candidates: only people who can open the session, never the caller. */
export interface CloudCpMentionCandidates {
	people: CloudCpMentionPerson[];
	teams: CloudCpMentionTeam[];
}

export interface CloudCpMentionCandidatesQuery {
	q?: string;
	limit?: number;
}

// ---------------------------------------------------------------------------
// Asides: a message that mentions people starts a thread between them about
// it, which the agent never reads.
// ---------------------------------------------------------------------------

/** What kind of message a comment thread is about. */
export type CloudCpAsideAnchorKind = "user_message" | "steer" | "agent_message";

/** A person named on a comment thread: who started, resolved or sent it. Never an email address. */
export interface CloudCpAsidePerson {
	userId: string;
	name: string;
}

/**
 * GET /orgs/{orgId}/sessions/{sessionId}/asides: one aside (a comment thread,
 * as the person sees it) as the caller sees it.
 */
export interface CloudCpAside {
	asideId: string;
	/** The message it is about. */
	anchor: { sequence: number; kind?: CloudCpAsideAnchorKind; turnId?: string; itemId?: string; clientMessageId?: string };
	replyCount: number;
	lastReplyAt?: string;
	/** The caller is in it and something by someone else is newer than when they last read it. */
	unread: boolean;
	muted: boolean;
	/** `tag`: a message that mentioned people started it; `comment`: someone commented. Absent means `tag`. */
	origin?: "tag" | "comment";
	/** The exact passage it is about; absent for a thread on the whole message. */
	quote?: string;
	startedBy?: CloudCpAsidePerson;
	resolvedAt?: string;
	resolvedBy?: CloudCpAsidePerson;
	sentToAgentAt?: string;
	sentToAgentBy?: CloudCpAsidePerson;
	/** The message the last send to the agent became, to jump to it. */
	sentMessage?: CloudCpAsideSentMessage;
	/** The newest comment the agent has received; later ones are new since the last send. */
	lastSentReplyId?: string;
	/** When the thread last changed (a comment, resolve, reopen or send). */
	lastActivityAt?: string;
	/** Its state changes, oldest first, shown as system rows among the comments by sequence. Absent from an older control plane. */
	history?: CloudCpAsideHistoryEntry[];
}

/** One state change of a comment thread: "{Name} resolved this", "reopened this", "sent this thread to the agent". */
export interface CloudCpAsideHistoryEntry {
	kind: "resolved" | "reopened" | "sent_to_agent";
	actor: CloudCpAsidePerson;
	at: string;
	/** Its session event; orders it among the comments (CloudCpAsideReply.sequence). */
	sequence: number;
	/** `sent_to_agent`: the comment sent as the request. */
	replyId?: string;
	/** `sent_to_agent`: the message the thread became. */
	sentMessage?: CloudCpAsideSentMessage;
}

/** GET /me/comment-threads: one row of the threads view. */
export interface CloudCpCommentThread {
	orgId: string;
	sessionId: string;
	projectId: string;
	sessionTitle: string;
	projectName: string;
	/** The session ended: the thread is read-only. */
	sessionTerminated: boolean;
	/** The caller may prompt the session's agent, so the pane offers "Also send to agent". Absent from an older control plane. */
	canPrompt?: boolean;
	/** When the message the thread is about was sent; absent when that message is gone. */
	anchorAt?: string;
	aside: CloudCpAside;
	/** The newest comment; absent for a tagged message's thread with no reply yet. */
	lastComment?: { replyId?: string; authorUserId?: string; authorName: string; preview: string; at: string };
	/** Up to three people, whoever commented most recently first. */
	participants: Array<{ userId: string; name: string; avatarUrl?: string }>;
	participantCount: number;
	commentCount: number;
	unread: boolean;
	muted: boolean;
	sentToAgentAt?: string;
	lastActivityAt: string;
}

/** GET /me/comment-threads: a page of the caller's threads. */
export interface CloudCpCommentThreadPage {
	items: CloudCpCommentThread[];
	hasMore: boolean;
	nextCursor?: string;
}

export interface CloudCpCommentThreadQuery {
	status?: "open" | "resolved";
	unread?: boolean;
	cursor?: string;
	limit?: number;
}

/** POST /orgs/{orgId}/sessions/{sessionId}/asides: a new comment thread with its first comment; idempotent on clientMessageId. */
export interface CloudCpAsideCreateRequest {
	anchor: { sequence: number };
	quote?: string;
	text: string;
	mentions?: CloudCpMentionToken[];
	clientMessageId: string;
}

/** The message a reply with sendToAgent sent the agent. */
export interface CloudCpAsideSentMessage {
	sequence: number;
	turnId?: string;
	clientMessageId?: string;
}

/** A thread as "Also send to agent" sent it, on the user message the agent got. */
export interface CloudCpFromAside {
	asideId: string;
	quote?: string;
	anchorKind?: CloudCpAsideAnchorKind;
	anchorExcerpt?: string;
	/** The reply sent with the box ticked: what the agent was asked to do. Absent when it was empty ("Address this thread."). Not among comments. */
	requestText?: string;
	/** The thread was sent before; this carries only the comments written since (previouslySentAt). */
	sinceSent?: boolean;
	previouslySentAt?: string;
	/** The comments the message covers, not counting the request: comments plus omittedComments. */
	commentCount?: number;
	/** Comments the limits left out of the middle. */
	omittedComments?: number;
	comments: Array<{ authorUserId?: string; authorName: string; text: string; createdAt?: string }>;
}

export interface CloudCpAsideListResponse {
	items: CloudCpAside[];
}

/** The message that started an aside, as the transcript shows it. */
export interface CloudCpAsideMessage {
	kind?: CloudCpAsideAnchorKind;
	sequence: number;
	turnId?: string;
	text: string;
	mentions: CloudCpEventMention[];
	authorUserId?: string;
	authorName?: string;
	createdAt: string;
}

export interface CloudCpAsideReply {
	replyId: string;
	asideId: string;
	text: string;
	mentions: CloudCpEventMention[];
	authorUserId: string;
	authorName: string;
	createdAt: string;
	/** When its author last edited it. */
	editedAt?: string;
	/** Its chat.aside_reply event, which orders it among the thread's history entries. */
	sequence?: number;
	/** Its newest edit's chat.aside_reply_edited event; absent when it was never edited. */
	editedSequence?: number;
}

/** GET /orgs/{orgId}/sessions/{sessionId}/asides/{asideId}: the message and a page of replies, oldest first. */
export interface CloudCpAsideThread {
	aside: CloudCpAside;
	message: CloudCpAsideMessage;
	replies: CloudCpAsideReply[];
	hasMore: boolean;
	nextCursor?: string;
}

export interface CloudCpAsideThreadQuery {
	cursor?: string;
	limit?: number;
}

/** POST /orgs/{orgId}/sessions/{sessionId}/asides/{asideId}/replies; idempotent on clientMessageId. */
/** A comment as the sender's client showed it: its id and the version shown (editedSequence, else sequence). */
export interface CloudCpAsideSeenComment {
	replyId: string;
	version: number;
}

interface CloudCpAsideReplyBase {
	text: string;
	mentions?: CloudCpMentionToken[];
	clientMessageId: string;
}

/**
 * A reply, or with sendToAgent a reply that also sends the thread to the
 * agent and resolves it ("Also send to agent"). That one names what the
 * sender read: seen, every comment shown at the version shown (at most 500),
 * and throughSequence, the newest of them, as the upper bound. A comment the
 * send would carry that is missing from seen, newer than listed or after
 * throughSequence is refused with 409 thread_changed.
 */
export type CloudCpAsideReplyRequest =
	| (CloudCpAsideReplyBase & { sendToAgent?: false })
	| (CloudCpAsideReplyBase & { sendToAgent: true; throughSequence: number; seen: CloudCpAsideSeenComment[] });

export interface CloudCpNotificationEvent {
	sequence: number;
	orgId: string;
	recipientUserId: string;
	kind: "notification_created" | "notification_updated" | "notification_resolved";
	notification: CloudCpNotification;
	createdAt: string;
}

export interface CloudCpNotificationListQuery extends CloudCpListQuery {
	status?: "unread" | "read" | "all";
}

export interface CloudCpNotificationListResponse {
	items: CloudCpNotification[];
	page: CloudCpPageInfo;
	unreadCount: number;
	latestSequence: number;
}

export interface CloudCpNotificationEventsResponse {
	items: CloudCpNotificationEvent[];
	hasMore: boolean;
}

export interface CloudCpListQuery {
	/** Page size, 1-100 (control-plane default: 50). */
	limit?: number;
	/** Opaque cursor from a previous page's `page.nextCursor`. */
	cursor?: string;
}

/**
 * GET /orgs/{orgId}/projects: the projects without the caller's standalone
 * agents ("exclude"), or only those agents ("only"). Omitted lists both; an
 * older control plane ignores it and lists every project.
 */
export interface CloudCpProjectListQuery extends CloudCpListQuery {
	standaloneAgents?: "exclude" | "only";
}

// ---------------------------------------------------------------------------
// Projects (`resource_handlers.go`)
// ---------------------------------------------------------------------------

import type { ChatFileReference, FileAnnotationResolution } from "../../../shared/chat-file-reference";
import type { AddAgentAccountInput, BillingNudgeSignals, RenameAgentAccountInput, CloudAgentAccount, CloudAgentAccountLimits, CloudAgentAccountLimitWindow, CloudAgentAccountTokenUsage, CloudTokenCounts, CloudTokenUsageByModel, CloudTokenUsageHour, OfferingCloudSuggestions, OfferingNudges, SessionAgentAccount } from "../../../../../packages/cloud-client/src/types";
import type { SessionForkOptions } from "../../../../../packages/cloud-client/src/types";
import type { CreateCustomModelConnectionInput, CustomModelCheck, CustomModelCheckResult, CustomModelConnection, CustomModelConnectionList, CustomModelProtocol, UpdateCustomModelConnectionInput, VerifyCustomModelInput } from "../../../../../packages/cloud-client/src/types";
import type { ComputeConnection, ComputeProvider, ComputeProviderField, CreateComputeConnectionInput, SessionCompute, SessionFailureOwner, UpdateComputeConnectionInput } from "../../../../../packages/cloud-client/src/types";

// ---------------------------------------------------------------------------
// Bring-your-own compute (`/orgs/{orgId}/compute/*`, offered with byo_compute)
// ---------------------------------------------------------------------------

/** A provider the org may connect its own account of, with its connection fields. */
export type CloudCpComputeProvider = ComputeProvider;
/** One field a provider's connection takes; a secret field is write-only. */
export type CloudCpComputeProviderField = ComputeProviderField;
/** One of the org's own compute accounts; its secrets are never returned. */
export type CloudCpComputeConnection = ComputeConnection;
export type CloudCpCreateComputeConnectionRequest = CreateComputeConnectionInput;
export type CloudCpUpdateComputeConnectionRequest = UpdateComputeConnectionInput;
/** Where a session runs: AO Cloud, or one of the org's own compute connections. */
export type CloudCpSessionCompute = SessionCompute;
/** Whose failure a session's startup error was. */
export type CloudCpSessionFailureOwner = SessionFailureOwner;
import type { Project as CloudProjectSchema, OrchestratorMode as CloudOrchestratorModeSchema, ProjectRoutineList, ProjectFollowUpList, OrchestratorIdentityView as CloudOrchestratorIdentitySchema, SetOrchestratorIdentityInput, CreateOrchestratorInput, ProjectRepositoryEntry, ProjectRepositoryChange, EnsureChatOrchestratorInput, EnsureChatOrchestratorResult, ProjectConfig, ProjectAgentConfig, ProjectSettingsInput, ProjectRoleConfig, ProjectReviewer, ProjectEnvironment, ProjectIntakeStatus, ProjectTrackerIntake, BrowserSignins, Automation, AutomationRun, AutomationList, AutomationRunList, CreateAutomationInput, UpdateAutomationInput, ServiceKey, ServiceKeyLevel, ServiceKeyList, ServiceKeyComputer, SetServiceKeyComputersInput, CreateServiceKeyInput, CreatedServiceKey, Secret, SecretList, SecretMode, SecretInjection, CreateSecretInput, UpdateSecretInput } from "../../../../../packages/cloud-client/src/types";
export type { ProjectRoutineList as CloudCpProjectRoutineList, ProjectFollowUpList as CloudCpProjectFollowUpList };

export type CloudCpProjectAgentConfig = ProjectAgentConfig;
/** A project's environment variables; `value` only for an owner or admin (`editable`). */
export type CloudCpProjectEnvironment = ProjectEnvironment;
export type CloudCpSecret = Secret;
export type CloudCpSecretList = SecretList;
export type CloudCpSecretMode = SecretMode;
export type CloudCpSecretInjection = SecretInjection;
export type CloudCpCreateSecretRequest = CreateSecretInput;
export type CloudCpUpdateSecretRequest = UpdateSecretInput;
/** Whose secrets: a project's, by id, or the signed-in person's own in the org. */
export type CloudCpSecretScope = { projectId: string } | "me";
export type CloudCpProjectIntakeStatus = ProjectIntakeStatus;
export type CloudCpBrowserSignins = BrowserSignins;
/** A project's issue intake rule (config.trackerIntake). */
export type CloudCpProjectTrackerIntake = ProjectTrackerIntake;
/** A scheduled prompt a project's worker runs in AO Cloud (`automation_handlers.go`). */
export type CloudCpAutomation = Automation;
export type CloudCpAutomationRun = AutomationRun;
export type CloudCpAutomationList = AutomationList;
export type CloudCpAutomationRunList = AutomationRunList;
export type CloudCpCreateAutomationRequest = CreateAutomationInput;
export type CloudCpUpdateAutomationRequest = UpdateAutomationInput;
/** An organization key a script, CI job or bot calls AO Cloud with. */
export type CloudCpServiceKey = ServiceKey;
export type CloudCpServiceKeyLevel = ServiceKeyLevel;
export type CloudCpServiceKeyList = ServiceKeyList;
export type CloudCpServiceKeyComputer = ServiceKeyComputer;
export type CloudCpSetServiceKeyComputersInput = SetServiceKeyComputersInput;
export type CloudCpCreateServiceKeyRequest = CreateServiceKeyInput;
export type CloudCpCreatedServiceKey = CreatedServiceKey;
/** A model endpoint the user saved for Cloud (custom-model-endpoints). */
export type CloudCpCustomModelConnection = CustomModelConnection;
export type CloudCpCustomModelConnectionList = CustomModelConnectionList;
export type CloudCpCustomModelProtocol = CustomModelProtocol;
export type CloudCpCustomModelCheck = CustomModelCheck;
export type CloudCpCreateCustomModelConnectionRequest = CreateCustomModelConnectionInput;
export type CloudCpUpdateCustomModelConnectionRequest = UpdateCustomModelConnectionInput;
export type CloudCpVerifyCustomModelRequest = VerifyCustomModelInput;
export type CloudCpCustomModelCheckResult = CustomModelCheckResult;
export interface CloudCpCustomModelConnectionResponse {
	connection: CloudCpCustomModelConnection;
}
export interface CloudCpVerifyCustomModelResponse {
	connection: CloudCpCustomModelConnection;
	result: CloudCpCustomModelCheckResult;
}
export type CloudCpProjectRoleConfig = ProjectRoleConfig;
/**
 * Where a Coder project's orchestrator runs (config.orchestratorSandboxProvider):
 * "freestyle", the default and the same as absent (the Cloud VM: boat), or "coder".
 */
export type CloudCpOrchestratorSandboxProvider = NonNullable<ProjectConfig["orchestratorSandboxProvider"]>;
export type CloudCpProjectReviewer = ProjectReviewer;
/**
 * PATCH /orgs/{orgId}/projects/{projectId}/settings. `config.coder` accepts
 * `workspaceNamePrefix` (an empty string returns to the default `ao`) and
 * `parameters` (template parameter overrides, merged key by key); the rest of
 * a project's coder config is fixed at creation.
 */
export type CloudCpProjectSettingsRequest = Omit<ProjectSettingsInput, "config"> & {
	config?: Omit<NonNullable<ProjectSettingsInput["config"]>, "coder" | "postCreate" | "preRemove"> & {
		coder?: { workspaceNamePrefix?: string; parameters?: Record<string, string> };
		/** Setup and Cleanup steps; arrays replace the stored list and [] clears it. */
		postCreate?: CloudCpProjectScriptStep[];
		preRemove?: CloudCpProjectScriptStep[];
		/** The project's additional repositories; replaces the stored list, [] clears it. */
		repos?: CloudCpProjectRepo[];
		agentStartsIn?: CloudCpAgentStartsIn;
		/** Bring-your-own Coder working directory for this project; "" uses the connection's. */
		workingDirectory?: string;
		/** Instructions added to every worker's prompt (16 KB at most). */
		agentRules?: string;
		/** Instructions added to the orchestrator's prompt (16 KB at most). */
		orchestratorRules?: string;
	};
};

/**
 * One additional repository of a project (config.repos). Every session clones
 * it beside the main repository's checkout, in the folder named after it, and
 * checks out the session branch there too.
 */
export interface CloudCpProjectRepo {
	/** https://github.com/<owner>/<name> */
	url: string;
	branch?: string;
}

/**
 * A Setup or Cleanup step: a plain command runs in the main repository; an
 * object with `repository` (the canonical URL of one of the project's
 * repositories) runs in that repository's folder.
 */
/**
 * A stored Setup or Cleanup step: the command, or for a step in another
 * repository the command wrapped to run from that repository's folder (see
 * repoScriptCommand). The control plane also accepts {command, repository} and
 * stores it in the wrapped form.
 */
export type CloudCpProjectScriptStep = string | { command: string; repository?: string; timeoutMinutes?: number };

/** Where a project's coding agent starts: its main repository, or the folder holding every repository. */
export type CloudCpAgentStartsIn = "repository" | "parent";

/**
 * POST /orgs/{orgId}/projects/standalone (requires an Idempotency-Key header):
 * a project without a repository. Its sessions start in an empty folder.
 */
export interface CloudCpCreateStandaloneProjectRequest {
	/** 1-120 characters. */
	displayName: string;
	config?: Record<string, unknown>;
}

export interface CloudCpProject {
	id: string;
	orgId: string;
	displayName: string;
	repositoryUrl: string;
	defaultBranch: string;
	githubRepositoryId?: string;
	config: ProjectConfig;
	/**
	 * A standalone agent's project: its owner's one worker session, with no
	 * repository. Only its owner lists it; others reach it through a share.
	 * Absent from older control planes.
	 */
	standaloneAgent?: boolean;
	/**
	 * Whether the caller may change config.sandboxDocker and
	 * config.agentsCanUseSudo. Absent from older control planes, where only the
	 * settings PATCH's 403 says so.
	 */
	canEditSandbox?: CloudProjectSchema["canEditSandbox"];
	/**
	 * An orchestrator its owner created in Orchestrator V2: listed and worked
	 * in only by them. Absent otherwise and from older control planes.
	 */
	privateOrchestrator?: boolean;
	/**
	 * How Orchestrator V2 shows the project's orchestrator. Absent for a
	 * standalone agent and from control planes without orchestrators.
	 */
	identity?: CloudOrchestratorIdentitySchema;
	/**
	 * Which orchestrator the project runs, the same for everyone in it. Absent
	 * for a standalone agent and from control planes without a project mode.
	 */
	orchestratorMode?: CloudOrchestratorModeSchema;
	/** Who made the project (a control-plane user id): the person who may switch its orchestratorMode. */
	createdByUserId?: string;
	createdAt: string;
	updatedAt: string;
}

/** Orchestrator V2's view of a cloud project's orchestrator (offering.features lists "orchestrators"). */
export type CloudCpOrchestratorIdentity = CloudOrchestratorIdentitySchema;
/** PATCH /orgs/{orgId}/projects/{projectId}/identity: omitted and null fields are kept. */
export type CloudCpSetOrchestratorIdentityRequest = SetOrchestratorIdentityInput;
/** POST /orgs/{orgId}/orchestrators (requires an Idempotency-Key header). */
export type CloudCpCreateOrchestratorRequest = Omit<CreateOrchestratorInput, "config"> & { config?: Record<string, unknown> };
/** One repository of a project, its main one first (GET .../repos). */
export type CloudCpProjectRepository = ProjectRepositoryEntry;
/** A repository change's answer: the project and its repositories after it. */
export type CloudCpProjectRepositoryChange = Omit<ProjectRepositoryChange, "project"> & { project: CloudCpProject };
export type CloudCpEnsureChatRequest = EnsureChatOrchestratorInput;
/** Where the project's orchestrator is (POST .../orchestrator/ensure-chat). */
export type CloudCpEnsureChatResult = Omit<EnsureChatOrchestratorResult, "session"> & { session?: CloudCpSession };

/**
 * POST /orgs/{orgId}/standalone-agents (requires an Idempotency-Key header): a
 * standalone agent, the session create's body without projectId and kind. The
 * control plane makes the agent its own project and starts its one worker
 * session there. Offered when offering.features lists "standalone_agents".
 */
export type CloudCpCreateStandaloneAgentRequest = Omit<CloudCpCreateSessionRequest, "projectId" | "kind">;

export interface CloudCpStandaloneAgentResponse {
	project: CloudCpProject;
	session: CloudCpSession;
}

/** POST /orgs/{orgId}/projects (requires an Idempotency-Key header). */
export interface CloudCpCreateProjectRequest {
	/** 1-120 characters. */
	displayName: string;
	/** Must be an https URL. */
	repositoryUrl: string;
	/** 1-255 characters. */
	defaultBranch: string;
	config?: Record<string, unknown>;
	/**
	 * Optional coder dev-kit config chosen at project setup (template picker +
	 * size/startup + extra repos). Stored on the project; every coder session of
	 * the project inherits it. Absent = default template, single repo.
	 */
	coder?: CloudCpProjectCoderConfig;
}

export interface CloudCpProjectCoderConfig {
	/** Coder template UUID from GET /orgs/{orgId}/sandbox/coder/templates. Omit for the default template. */
	templateId?: string;
	/** t-shirt size the template maps to a VM SKU. Only with a non-default template. */
	size?: "small" | "medium" | "large";
	/** Optional shell snippet the template runs after checkout. Only with a non-default template. */
	startupScript?: string;
	/** Additional repositories every session of the project clones alongside the primary repo. */
	extraRepos?: CloudCpSessionRepo[];
	/**
	 * Prefix for the project's new Coder workspace names (`<prefix>-o-<id>` / `<prefix>-w-<word>-<id>`).
	 * Empty/absent keeps the default `ao`. Must match `^[a-z][a-z0-9-]{0,19}$`
	 * without a trailing `-` or a `--` run.
	 */
	workspaceNamePrefix?: string;
	/**
	 * Coder template parameter overrides (name -> value), only the values the
	 * user changed from the template default. A `list(string)` value is a JSON
	 * array string and a `bool` value is "true" or "false".
	 */
	parameters?: Record<string, string>;
}

/** PATCH /orgs/{orgId}/projects/{projectId} */
export interface CloudCpUpdateProjectRequest {
	displayName: string;
	defaultBranch: string;
}

export interface CloudCpProjectResponse {
	project: CloudCpProject;
}

export interface CloudCpProjectListResponse {
	items: CloudCpProject[];
	page: CloudCpPageInfo;
}

/** DELETE /orgs/{orgId}/projects/{projectId} responds 202: archive is asynchronous. */
export interface CloudCpProjectDeletedResponse {
	project: {
		id: string;
		deleted: boolean;
	};
}

// ---------------------------------------------------------------------------
// Sessions (`resource_handlers.go`)
// ---------------------------------------------------------------------------

export type CloudCpSessionKind = "worker" | "orchestrator";

export type CloudCpSessionMode = "read-only" | "standard" | "trusted";
export type CloudCpInterfaceMode = "tui" | "chat";

/** POST /orgs/{orgId}/sessions (requires an Idempotency-Key header). */
export interface CloudCpCreateSessionRequest {
	projectId: string;
	kind: CloudCpSessionKind;
	/** Coding-agent harness identifier (e.g. "claude-code"), 1-120 characters. */
	harness: string;
	/** 1-100 characters. */
	displayName: string;
	/** Up to 65536 bytes. */
	prompt: string;
	/** Defaults to "trusted" on the control plane when omitted. */
	mode?: CloudCpSessionMode;
	/**
	 * Coding-agent model the session launches with (harness-native id). Optional:
	 * omitted uses the harness default.
	 */
	model?: string;
	/**
	 * One of the caller's custom model endpoints the session runs on, with
	 * model one of its models (its default when omitted). Sent only when the
	 * organization's offering lists custom-model-sessions.
	 */
	modelConnectionId?: string;
	reasoningEffort?: string;
	/**
	 * Approval mode the opening prompt's turn runs with, for a session that
	 * starts in Chat. Omitted lets the worker derive it from the session's mode.
	 */
	approvalMode?: "default" | "accept-edits" | "auto" | "bypass-permissions";
	deniedCommands?: string[];
	sandboxProviderConnectionId?: string;
	/**
	 * One of the org's own compute connections to run the session on, or "" for
	 * the Orchestrator VM. Omitted, the control plane applies the project's
	 * default (config.defaultComputeConnectionId) while the org has
	 * byo_compute, else the Orchestrator VM. Only sent with byo_compute.
	 */
	computeConnectionId?: string;
	/**
	 * Sandbox provider for this session. Optional: omitted uses the control
	 * plane default. When set it must be one of `sandboxProviders.available`
	 * from `/me`.
	 */
	provider?: string;
	/** "artifact" asks the agent for a file deliverable; needs offering.artifacts. */
	requestedOutput?: "artifact";
	/** Interface the session starts in. Omitted, or a harness without Chat, starts in the terminal. */
	interfaceMode?: CloudCpInterfaceMode;
	/**
	 * The user's default session interface (Settings > General), for a create
	 * without interfaceMode: the control plane resolves the session's
	 * interface from it exactly as the local daemon resolves a spawn's (an
	 * orchestrator starts in Chat where its harness can), and an orchestrator
	 * keeps it for the workers it spawns. An older control plane rejects the
	 * field (see createCloudSession).
	 */
	defaultInterfaceMode?: CloudCpInterfaceMode;
	/**
	 * Branch to continue: one already on the repository is checked out from its
	 * commits. Only sent when offering.features lists session.branch; an older
	 * control plane rejects the whole create.
	 */
	branch?: string;
	/**
	 * A conversation uploaded to transcript-imports/{id}, which the session
	 * resumes instead of starting from prompt. Only sent when
	 * offering.features lists session.transcriptImport.
	 */
	transcriptImportId?: string;
	/** Artifact files uploaded to artifact-imports/{id}; only when offering.features lists session.artifactImport. */
	artifactImportId?: string;
	repositories?: { url: string; commit: string }[];
}

export interface CloudCpSessionStartResponse {
	state: "starting" | "placed" | "failed";
	error?: { code: string; message: string };
}

export interface CloudCpSessionRepo {
	url: string;
	branch?: string;
}

/** GET /orgs/{orgId}/sandbox/coder/templates */
export interface CloudCpCoderTemplate {
	id: string;
	name: string;
	displayName: string;
	description: string;
	icon: string;
	// The per-workspace coder_parameter names this template declares (e.g.
	// "size", "startup_script"). The picker only offers a control when its
	// parameter is present, so a template that declares none shows no form.
	parameters: string[];
}

export interface CloudCpCoderTemplatesResponse {
	templates: CloudCpCoderTemplate[];
}

/** The value types a Coder template parameter declares. */
export type CloudCpCoderTemplateParameterType = "string" | "number" | "bool" | "list(string)";

export interface CloudCpCoderTemplateParameterOption {
	name: string;
	value: string;
	description?: string;
}

/** A problem Coder found with a parameter's value. */
export interface CloudCpCoderTemplateParameterDiagnostic {
	/** "error" or "warning". */
	severity: string;
	summary: string;
	detail?: string;
}

/**
 * One rich parameter of a Coder template's active version
 * (GET /orgs/{orgId}/coder-templates/{templateId}/parameters, or POST
 * .../parameters/evaluate with draft values).
 */
export interface CloudCpCoderTemplateParameter {
	name: string;
	displayName?: string;
	description?: string;
	type: CloudCpCoderTemplateParameterType;
	/** Coder's form hint (e.g. "dropdown", "radio", "multi-select"); informational. */
	formType?: string;
	/** False when the value is fixed once a workspace is created. */
	mutable: boolean;
	required: boolean;
	/** Encoded like a project override: JSON array string for list(string), "true"/"false" for bool. */
	defaultValue?: string;
	options?: CloudCpCoderTemplateParameterOption[];
	order?: number;
	/** Coder's problems with the value; only set when evaluated against draft values. */
	diagnostics?: CloudCpCoderTemplateParameterDiagnostic[];
}

export interface CloudCpCoderTemplateParametersResponse {
	parameters: CloudCpCoderTemplateParameter[];
}

/**
 * Who runs the worker and the agent inside a bring-your-own Coder workspace:
 * AO's own `ao-worker` user (the default) or the workspace's login user.
 */
export type CloudCpCoderWorkerUser = "ao-worker" | "workspace";

/**
 * GET /orgs/{orgId}/coder-config — an org's bring-your-own-Coder connection.
 * Non-secret fields only: the stored API token is never echoed back, surfaced
 * here solely as `tokenSet`.
 */
export interface CloudCpOrgCoderConfig {
	/** Coder deployment base URL or IP (http or https). */
	baseUrl: string;
	/**
	 * Coder owner/username new workspaces are created under. The control plane
	 * derives it from the API token on save, so it is always present once stored.
	 */
	owner?: string;
	/**
	 * Default Coder template id (a UUID) new workspaces use. Optional: a
	 * bring-your-own org leaves it empty and picks the template per project.
	 */
	defaultTemplateId?: string;
	/** The org-default template id as the control plane names it on the wire. */
	templateId?: string;
	/** Optional agent name the sandbox connects through. */
	agentName?: string;
	/**
	 * Optional PrivateLink VPC endpoint service name (the
	 * `coder_endpoint_service_name` Terraform output), set only when the Coder lives
	 * in a private VPC. AO ops provisions the VPC endpoint from it.
	 */
	endpointServiceName?: string;
	/** Optional AWS region for the PrivateLink endpoint (e.g. eu-north-1). */
	region?: string;
	/** Org-level Coder template parameter values, set by AO ops. */
	parameters?: Record<string, string>;
	durableRoot?: string;
	requireMountedDurableRoot?: boolean;
	startupTimeoutSeconds?: number;
	/** Absent means "ao-worker". */
	workerUser?: CloudCpCoderWorkerUser;
	/** Shell command polled as the workspace user until it exits 0, before the worker starts. */
	readyProbe?: string;
	/** How long to poll `readyProbe` (30..3600); absent means 900. */
	readyProbeTimeoutSeconds?: number;
	/** Reuse a matching checkout under ~/work; absent means true with the workspace user. */
	reuseExistingCheckout?: boolean;
	/**
	 * Where the session works: absolute, or starting with `~/` or `$HOME/`, and may
	 * name the repository as `{repo}`. Requires the workspace user.
	 */
	workingDirectory?: string;
	/** Keep the agent from reading or editing secret env files (.env, .env.*); absent means true. */
	protectSecretFiles?: boolean;
	/** The request headers sent to this Coder. Their values are never returned. */
	headerNames?: string[];
	/** True when an API token is stored. The token itself is never returned. */
	tokenSet: boolean;
	/**
	 * False when the org may no longer save a connection (it lacks the coder
	 * capability) but still has this one, which it can read and remove.
	 * Absent means true.
	 */
	editable?: boolean;
}

export interface CloudCpOrgCoderConfigResponse {
	/** The stored config, or null when the org has none configured yet. */
	coderConfig: CloudCpOrgCoderConfig | null;
	/** The org may save a connection; absent from older control planes (true). */
	editable?: boolean;
}

/**
 * PUT /orgs/{orgId}/coder-config. The slimmed form sends only `baseUrl` and
 * `token`; the control plane derives the workspace owner from the token and the
 * template is chosen per project, so `owner` and `defaultTemplateId` are optional.
 */
export interface CloudCpPutOrgCoderConfigRequest {
	baseUrl: string;
	/** Raw Coder API token; stored encrypted and never echoed back. Omit to keep the existing token. */
	token?: string;
	/** Optional: derived from the token when omitted. */
	owner?: string;
	/** Optional: the template is chosen per project, not at the org level. */
	defaultTemplateId?: string;
	agentName?: string;
	/** Optional PrivateLink VPC endpoint service name; omit for a directly reachable Coder. */
	endpointServiceName?: string;
	/** Optional AWS region for the PrivateLink endpoint. */
	region?: string;
	// The fields below are org settings the form carries through so a save does
	// not drop them (the PUT replaces the whole config). Send each only when set:
	// the control plane rejects unknown fields, so an older one refuses a body
	// that names a field it predates.
	/** The org-default template id (the control plane's field name). */
	templateId?: string;
	parameters?: Record<string, string>;
	durableRoot?: string;
	requireMountedDurableRoot?: boolean;
	startupTimeoutSeconds?: number;
	/** Omit for the default "ao-worker". */
	workerUser?: CloudCpCoderWorkerUser;
	/** Max 1000 characters. */
	readyProbe?: string;
	/** 30..3600; omit for the default 900. */
	readyProbeTimeoutSeconds?: number;
	reuseExistingCheckout?: boolean;
	/** Only with workerUser "workspace". */
	workingDirectory?: string;
	/** Omit for the default true. */
	protectSecretFiles?: boolean;
	/**
	 * Request headers by name, for a gateway in front of the Coder. They replace
	 * the stored ones; an empty value keeps the stored value of that name. Only
	 * with the offering feature coder-request-headers.
	 */
	headers?: Record<string, string>;
}

export interface CloudCpSession {
	id: string;
	orgId: string;
	projectId: string;
	kind: string;
	harness: string;
	reviewerHarness?: string;
	/** The session's own reviewer model; absent inherits the project's reviewer. */
	reviewerModel?: string;
	/** The session's own reviewer effort; absent inherits the project's reviewer. */
	reviewerEffort?: string;
	autoReviewEnabled?: boolean;
	displayName: string;
	branch: string;
	mode: string;
	/** Coding-agent model the session launched with; empty or absent means the harness default. */
	model?: string;
	/**
	 * The model the session runs now: its owner's Chat pick, else `model`.
	 * The control plane always sends it, "" for the harness default; only an
	 * older one leaves it out (read `model` then).
	 */
	currentModel?: string;
	/** The reasoning effort its turns run with now; absent for the model's default. */
	currentReasoningEffort?: string;
	/** The approval mode a turn sent without one runs with; absent when the session's mode decides it. */
	currentApprovalMode?: string;
	interfaceMode: CloudCpInterfaceMode;
	deniedCommands: string[];
	activityState: string;
	status: string;
	/**
	 * The board lane the control plane derived with the shared Kanban reducer,
	 * the one the local daemon runs. Absent from older control planes and from
	 * responses that do not read the session's pull requests; the board then
	 * places the session from `status`.
	 */
	kanbanColumn?: string;
	/** The phrase on the session's card inside `kanbanColumn`, ready to render. */
	displayStatus?: string;
	runtimeConnected: boolean;
	sandboxProvider?: string;
	desiredState?: string;
	observedState?: string;
	runtimeState?: string;
	runtimeError?: string;
	/**
	 * Why the control plane paused the sandbox, other than for being idle:
	 * "free_cloud_used" while the org's free first hour is used (work kept;
	 * it resumes on its own once the org is entitled), "window_limit" or
	 * "weekly_limit" while its plan's usage window or week is used. Absent
	 * otherwise.
	 */
	pausedReason?: string;
	/** With pausedReason window_limit / weekly_limit, when that window or week resets. Absent from older control planes. */
	pausedResetsAt?: string;
	/**
	 * With pausedReason window_limit / weekly_limit, for a session paused with
	 * work in flight: whether that work resumes on its own once the plan admits
	 * it ("Stop auto-resume" turns it off). Absent otherwise and from older
	 * control planes.
	 */
	pausedAutoResume?: boolean;
	/** The turn its coding agent stopped on at its own usage limit, while it is held. */
	agentUsageLimit?: CloudCpSessionAgentUsageLimit;
	/**
	 * Why the session's worker has not started yet. Set while AO is retrying
	 * startup and kept once it gives up (`runtimeState === "terminated"`);
	 * cleared once the worker connects. `message` is user-facing text.
	 */
	startupError?: CloudCpSessionStartupError;
	/**
	 * The session's workspace page on the organization's own (bring-your-own)
	 * Coder deployment, from the session's creation (the workspace may not
	 * exist yet). Absent for AO's managed
	 * Coder, other providers, and older control planes.
	 */
	coderWorkspaceUrl?: string;
	/** Where the session runs (AO Cloud or the org's own compute). Absent from older control planes. */
	compute?: CloudCpSessionCompute;
	isTerminated: boolean;
	/**
	 * The session moved to another computer: the delete that finished its move
	 * ended it, and it continues there, so it cannot be restored here. Absent
	 * from an older control plane.
	 */
	movedAway?: boolean;
	autoInjectCI?: boolean;
	autoInjectReview?: boolean;
	terminateOnPrMerge?: boolean;
	prs: CloudCpSessionPullRequest[];
	/**
	 * Highest worker epoch the session has minted for its agent terminal. It
	 * advances on every fresh worker connection (resume from idle-pause,
	 * restore, re-provision), so the terminal can key on it and re-attach to the
	 * live agent instead of the dead epoch's exited terminal. Absent/0 when no
	 * worker has connected yet.
	 */
	workerEpoch?: number;
	/** The deliverable the session was created for. */
	requestedOutput?: "artifact";
	/** The guest the session was started for, when someone the project was shared with asked its orchestrator for it. */
	requestedBy?: CloudCpPersonRef;
	/** The person who started the session; only they share its files as public links. Absent when none is on record. */
	createdByUserId?: string;
	/** The bot (Cloud key) that owns the session. */
	ownerName?: string;
	/** The automation run the session was started for; such a session is shared only to watch, with teams and by link. */
	automationRunId?: string;
	/** What the session owns. Absent from older control planes. */
	outputType?: "none" | "pr" | "artifact" | "pr_artifact";
	/** How many committed artifact files the session has, while the deployment keeps artifacts. */
	artifactCount?: number;
	/** When the newest artifact file was committed; changes only when the files do. */
	artifactsUpdatedAt?: string;
	/**
	 * Committed artifact files: on a session read, and filled in by
	 * useCloudSessionsQuery for a listed session that has any.
	 */
	artifactFiles?: CloudCpSessionArtifact[];
	/** Whether the caller pinned the session in their sidebar. A pin is one person's. Absent from older control planes. */
	pinned?: boolean;
	/** When the caller pinned the session; present only while pinned. */
	pinnedAt?: string;
	/** Whether the caller can open side chats here. Absent from older control planes: none are offered. */
	sideChats?: CloudCpSideChatAvailability;
	createdAt: string;
	updatedAt: string;
}

/**
 * The turn a Cloud session's coding agent stopped on at its own provider usage
 * limit (not the plan's), held with the messages queued behind it until it runs
 * again. Absent from a control plane that does not hold one.
 */
export interface CloudCpSessionAgentUsageLimit {
	turnId: string;
	heldAt: string;
	/** Absent when the provider did not say, and while accountChanged. */
	resetsAt?: string;
	autoResume: boolean;
	/** The session moved to another account or agent since: offer Resume, not auto-resume. */
	accountChanged?: boolean;
	resumeError?: string;
}

/** PUT .../agent-usage-limit/auto-resume and POST .../agent-usage-limit/resume */
export interface CloudCpSessionAgentUsageLimitResponse {
	sessionId: string;
	agentUsageLimit?: CloudCpSessionAgentUsageLimit;
}

/** Session.sideChats. */
export interface CloudCpSideChatAvailability {
	available: boolean;
	reason?: string;
}

/** A side chat: a private conversation with a second copy of the session's agent, in the session's own sandbox. */
export interface CloudCpSideChat {
	id: string;
	sessionId: string;
	label: string;
	manualLabel: boolean;
	state: string;
	contextMode: string;
	harness?: string;
	model?: string;
	effort?: string;
	errorMessage?: string;
	hasWork: boolean;
	contextRebuiltAt?: string;
	createdAt: string;
	updatedAt: string;
}

export interface CloudCpSubagent {
	id: string;
	sessionId: string;
	parentId?: string;
	name: string;
	agent: string;
	model?: string;
	effort?: string;
	state: "working" | "needs_input" | "done" | "stopped" | "failed";
	result?: string;
	startedByAgent: boolean;
	ended?: boolean;
	worktreePath?: string;
	worktreeBranch?: string;
	createdAt: string;
	updatedAt: string;
}

/** POST /orgs/{orgId}/sessions/{sessionId}/side-chats/{sideChatId}/messages. */
export interface CloudCpSideChatMessageRequest {
	text: string;
	displayText?: string;
	content?: Array<{ type: string }>;
	attachmentIds?: string[];
}

export interface CloudCpSideChatTurn {
	id: string;
	sideChatId: string;
	clientMessageId?: string;
	state: string;
	createdAt: string;
}

export interface CloudCpSideChatEvent {
	sessionId: string;
	sequence: number;
	type: string;
	payload: Record<string, unknown>;
	createdAt: string;
}

export interface CloudCpSideChatEventPage {
	events: CloudCpSideChatEvent[];
	hasMore: boolean;
	nextAfter: number;
}

/** POST/DELETE /orgs/{orgId}/sessions/{sessionId}/pin */
export interface CloudCpSessionPinResponse {
	sessionId: string;
	pinned: boolean;
	pinnedAt?: string;
}

/** One committed artifact file of a cloud session. */
export interface CloudCpSessionArtifact {
	path: string;
	name: string;
	kind: "html" | "markdown" | "file";
	contentType: string;
	size: number;
	sha256: string;
	updatedAt: string;
	/** Set on a file the agent registered with `ao artifact add`. */
	registered?: boolean;
	/** The artifact's identity, kept when its file is renamed. */
	id?: string;
	/** The paths the artifact had before it was renamed, latest last. */
	previousPaths?: string[];
}

/** One kept version of a cloud artifact file, numbered per path; the newest is the committed file. */
export interface CloudCpArtifactVersionSummary {
	version: number;
	createdAt: string;
	/** Hex SHA-256 of the version's content. */
	fileFingerprint: string;
	size: number;
	/** Who wrote it: the session's agent, or a person through a save or restore. */
	source: "agent" | "user";
	harness?: string;
	/** The version this one restored, when it is a restore. */
	restoredFrom?: number;
}

/** GET /orgs/{orgId}/sessions/{sessionId}/artifacts/versions/{version} */
export interface CloudCpArtifactVersion extends CloudCpArtifactVersionSummary {
	path: string;
	/** The version's text, cut short when truncated is set. */
	content: string;
	truncated?: boolean;
}

/** PUT /orgs/{orgId}/sessions/{sessionId}/artifacts/content */
export interface CloudCpSaveArtifactRequest {
	path: string;
	content: string;
	/** The committed file's SHA-256 the edit started from; a changed file answers 409 artifact_changed. */
	expectedSha256: string;
}

/** One cloud chat message that matched a search, from GET /orgs/{orgId}/chat-search. */
export interface CloudCpChatSearchHit {
	sessionId: string;
	sessionTitle: string;
	projectId: string;
	/** The matching event's sequence in the session's chat. */
	sequence: number;
	role: "user" | "assistant";
	/** The matched text around the match. */
	snippet: string;
	createdAt: string;
}

/** GET /orgs/{orgId}/chat-search */
export interface CloudCpChatSearchResponse {
	results: CloudCpChatSearchHit[];
}

/**
 * A link someone else published and shared with the signed-in person
 * (listSharedArtifacts), by their email, a team they are in, or a workspace
 * they are a member of. It names no owner.
 */
export interface CloudCpSharedArtifact {
	linkId: string;
	name: string;
	contentType: string;
	size: number;
	updatedAt: string;
	access: "restricted" | "anyone";
	viewerUrl?: string;
	/** The first that holds: direct, shared with their email; team, with a team they are in; workspace, with their workspace. */
	via: "direct" | "team" | "workspace";
	/** Every team of theirs the link is shared with; empty when none. */
	teams: { id: string; name: string }[];
	/** Every workspace of theirs the link is shared with; empty when none (and on an older control plane). */
	workspaces?: { id: string; name: string }[];
	sharedAt: string;
}

/** What viewArtifactShare returns for a link that opens for the signed-in person. */
export interface CloudCpArtifactShareView {
	linkId: string;
	name: string;
	contentType: string;
	size: number;
	updatedAt: string;
	/** Where the file is served; a private link's carries a short-lived view token. */
	contentUrl: string;
	access?: "restricted" | "anyone";
	/** The link's viewer page; absent where the control plane has no viewer. */
	viewerUrl?: string;
	/** Present only for the link's owner. */
	you?: { owner: boolean };
}

import type {
	ArtifactComment,
	ArtifactCommentEditInput,
	ArtifactCommentsSnapshot,
	ArtifactCommentThread,
	ArtifactReplyInput,
	ArtifactThreadCreateInput,
	ArtifactCommentThreadStatus,
} from "../../../../../packages/shared/artifact-comments/types";

/** GET /artifact-shares/{linkId}/comments: every thread on one version of a link. */
export type CloudCpArtifactCommentsSnapshot = ArtifactCommentsSnapshot;
export type CloudCpArtifactCommentThread = ArtifactCommentThread;
export type CloudCpArtifactComment = ArtifactComment;
export type CloudCpArtifactThreadCreateRequest = ArtifactThreadCreateInput;
export type CloudCpArtifactReplyRequest = ArtifactReplyInput;
export type CloudCpArtifactCommentEditRequest = ArtifactCommentEditInput;
export type CloudCpArtifactCommentThreadStatus = ArtifactCommentThreadStatus;

/**
 * listArtifactShareComments: the snapshot with the ETag to send next time, or
 * notModified when the If-None-Match ETag still matches (HTTP 304).
 */
export type CloudCpArtifactCommentsResult =
	| { notModified: true; etag: string }
	| { notModified: false; etag: string | null; snapshot: CloudCpArtifactCommentsSnapshot };

/** POST /orgs/{orgId}/sessions/{sessionId}/artifacts/access */
export interface CloudCpArtifactAccessResponse {
	/** Control-plane path ending in "/"; append a file's escaped path. */
	filesPrefix: string;
	expiresAt: string;
}

/** POST /orgs/{orgId}/sessions/{sessionId}/renders/{renderId}/access */
export interface CloudCpRenderAccessResponse {
	/** Control-plane path that serves the one render. */
	url: string;
	expiresAt: string;
}

/**
 * A cloud session's startup failure. Known codes: workspace_not_ready,
 * terminal_unavailable, unsupported_architecture, durable_root_unavailable,
 * worker_never_started, bootstrap_failed, workspace_build_failed,
 * workspace_create_failed, working_directory_not_durable (the project's
 * working folder is outside the Coder durable root), sandbox_unresponsive (a
 * running session's compute stopped responding and every repair failed, so
 * it was stopped); treat any other code generically.
 */
export interface CloudCpSessionStartupError {
	code: string;
	message: string;
	/** RFC 3339 time the failure was recorded. */
	at: string;
	/**
	 * Redacted diagnostics (build and agent log tails) for bring-your-own
	 * compute, where the customer can act on them. Absent otherwise.
	 */
	detail?: string;
	/** Whose failure it was: the compute provider, AO's worker, or AO Cloud. */
	failureOwner?: CloudCpSessionFailureOwner;
	/** The provider's own reason when failureOwner is "provider" (quota_exceeded, unauthorized...). */
	providerErrorCode?: string;
}

/** POST /orgs/{orgId}/sessions/{sessionId}/startup-retry responds 202. */
export interface CloudCpRetrySessionStartupResponse {
	session: CloudCpSession;
}

export interface CloudCpInterfaceTransition {
	id: string;
	/** Mirrors the durable Cloud coordinator state machine. */
	phase:
		| "requested"
		| "preflighting"
		| "draining"
		| "source_stopping"
		| "source_stopped"
		| "target_starting"
		| "activating"
		| "completed"
		| "failed"
		| "cancelled"
		| "recovery_required";
	policy: "drain" | "interrupt";
	sessionId: string;
	sourceMode: CloudCpInterfaceMode;
	targetMode: CloudCpInterfaceMode;
	nativeConversationId?: string;
	errorCode?: string;
	errorDetail?: string;
	noticeAcknowledgedAt?: string;
	/** An agent switch's agents and models; absent on an interface-only switch. */
	sourceHarness?: string;
	targetHarness?: string;
	sourceModel?: string;
	targetModel?: string;
	targetReasoningEffort?: string;
	/** An account switch's accounts; absent on any other switch. */
	sourceAccountId?: string;
	targetAccountId?: string;
	createdAt: string;
	updatedAt: string;
	completedAt?: string;
}

export interface CloudCpInterfaceTransitionStatusResponse {
	supported: boolean;
	targetMode: CloudCpInterfaceMode;
	reasonCode?: string;
	reason?: string;
	transition?: CloudCpInterfaceTransition;
}

export interface CloudCpStartInterfaceTransitionRequest {
	targetMode: CloudCpInterfaceMode;
	policy: "drain" | "interrupt";
	model?: string;
	reasoningEffort?: string;
	/** Switches the session's agent to this harness, in targetMode (which may be its current one). */
	targetHarness?: string;
}

export interface CloudCpStartInterfaceTransitionResponse {
	transition: CloudCpInterfaceTransition;
}

/** DELETE /orgs/{orgId}/sessions/{sessionId}/interface-transition */
export interface CloudCpCancelInterfaceTransitionResponse {
	ok: boolean;
}

/** PUT /orgs/{orgId}/sessions/{sessionId}/interface-transition/{transitionId}/notice-acknowledgement */
export interface CloudCpAcknowledgeInterfaceTransitionNoticeResponse {
	ok: boolean;
}

export interface CloudCpSessionResponse {
	session: CloudCpSession;
}

export interface CloudCpUpdateSessionPreferencesRequest {
	reviewerHarness?: string;
	/** Empty inherits the project's reviewer; a new reviewerHarness clears it unless named too. */
	reviewerModel?: string;
	/** Empty inherits the project's reviewer; a new reviewerHarness clears it unless named too. */
	reviewerEffort?: string;
	autoReviewEnabled?: boolean;
	autoInjectCI?: boolean;
	autoInjectReview?: boolean;
	terminateOnPrMerge?: boolean;
}

export interface CloudCpSessionListResponse {
	items: CloudCpSession[];
	page: CloudCpPageInfo;
}

// ---------------------------------------------------------------------------
// Docker workspace review (`workspace_handlers.go`)
// ---------------------------------------------------------------------------

/** One changed file in a cloud workspace. */
export interface CloudCpWorkspaceDiffFile {
	path: string;
	status: "unmodified" | "modified" | "added" | "deleted" | "renamed" | "untracked" | "copied" | "changed";
	additions: number;
	deletions: number;
	binary: boolean;
}

/** Changed-file summary, compared with the session's HEAD. */
export interface CloudCpWorkspaceDiff {
	files: CloudCpWorkspaceDiffFile[];
	diffBaseRef: string;
	diffBaseSha?: string;
	truncated: { combined: boolean; stats: boolean };
}

/** Selected-file review details. */
export interface CloudCpWorkspaceDiffFileDetail extends CloudCpWorkspaceDiffFile {
	size: number;
	deleted: boolean;
	content: string;
	contentTruncated: boolean;
	diff: string;
	diffTruncated: boolean;
}

// ---------------------------------------------------------------------------
// Provider-neutral workspace review (`workspace_review_handlers.go`)
// ---------------------------------------------------------------------------

export type CloudCpWorkspaceReviewScope = "combined" | "committed" | "staged" | "unstaged" | "untracked";
export type CloudCpWorkspaceReviewStatus = "unmodified" | "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked";
export type CloudCpWorkspaceReviewSide = "before" | "after";

export interface CloudCpWorkspaceReviewFileSummary {
	path: string;
	previousPath?: string;
	status: CloudCpWorkspaceReviewStatus;
	additions: number;
	deletions: number;
	size: number;
	binary: boolean;
	editable: boolean;
	fileFingerprint: string;
}

export interface CloudCpWorkspaceReviewSections {
	staged: CloudCpWorkspaceReviewFileSummary[];
	unstaged: CloudCpWorkspaceReviewFileSummary[];
	untracked: CloudCpWorkspaceReviewFileSummary[];
	committed: CloudCpWorkspaceReviewFileSummary[];
}

export interface CloudCpWorkspaceReviewCommit {
	sha: string;
	subject: string;
	author: string;
	timestamp: string;
	files: CloudCpWorkspaceReviewFileSummary[];
}

export interface CloudCpWorkspaceReviewResponse {
	workspaceVersion: string;
	compareBaseSha?: string;
	compareBaseRef?: string;
	compareMode?: "base" | "head_fallback";
	files: CloudCpWorkspaceReviewFileSummary[];
	truncated: boolean;
	sections: CloudCpWorkspaceReviewSections;
	commits: CloudCpWorkspaceReviewCommit[];
	summary: { files: number; additions: number; deletions: number };
	ahead?: number;
	behind?: number;
	/**
	 * Every repository of a multi-repository session, the main one first. The
	 * workspace endpoints take a sibling's `name` as their `repository`
	 * parameter. Absent for a single-repository session.
	 */
	repositories?: CloudCpWorkspaceRepository[];
}

/** One repository checked out in a cloud session's workspace. */
export interface CloudCpWorkspaceRepository {
	/** The folder it is checked out into; the `repository` parameter for a sibling. */
	name: string;
	/** The name to show when it differs from the folder (the main repository's own name). */
	label?: string;
	/** owner/name on GitHub, when known. */
	repository?: string;
	branch?: string;
	/** True for the project's main repository. */
	main?: boolean;
	/** False while (or when) its checkout is missing from the workspace. */
	present: boolean;
}

/**
 * What a review reads instead of the session's checked-out worktree: another
 * branch (`branch`: a local name, or a remote one as `origin/<name>`) or one of
 * the session's pull requests (`prNumber`, with `sourceUrl` to tell
 * repositories apart). The expected SHAs fence a read to the tip and base its
 * history listed: a view that moved since answers 409 `WORKSPACE_REF_MOVED`.
 * A worker that predates views answers 501 `WORKSPACE_VIEW_UNSUPPORTED`.
 */
export interface CloudCpWorkspaceReviewView {
	branch?: string;
	prNumber?: number;
	sourceUrl?: string;
	expectedTipSha?: string;
	expectedBaseSha?: string;
	/** Picked commits of the view, sent repeated in a query string; none reads the view's whole range. */
	commitShas?: string[];
}

export interface CloudCpWorkspaceReviewFileQuery extends CloudCpWorkspaceReviewView {
	path: string;
	scope?: CloudCpWorkspaceReviewScope;
	commitSha?: string;
}

export interface CloudCpWorkspaceReviewFileResponse extends CloudCpWorkspaceReviewFileSummary {
	deleted: boolean;
	imageMediaType?: string;
	content: string;
	contentTruncated: boolean;
	diff: string;
	diffTruncated: boolean;
	compareBaseSha?: string;
	compareBaseRef?: string;
	compareMode?: "base" | "head_fallback";
	workspaceVersion: string;
	historical?: boolean;
}

export interface CloudCpWorkspaceReviewDiffsRequest extends CloudCpWorkspaceReviewView {
	scope: CloudCpWorkspaceReviewScope;
	paths: string[];
	contextLines: number;
	ignoreWhitespace: boolean;
	workspaceVersion?: string;
	commitSha?: string;
}

export interface CloudCpWorkspaceReviewDiffsResponse {
	workspaceVersion: string;
	groups: Array<{
		repository?: string;
		patch: string;
		truncated: boolean;
		includedPaths: string[];
		deferred: Array<{ path: string; reason: "binary" | "oversized" | "generated" | "long_line" | "budget_exceeded" }>;
		errors: Array<{ code: string; message: string }>;
	}>;
}

export interface CloudCpWorkspaceReviewRevisionQuery extends CloudCpWorkspaceReviewView {
	path: string;
	scope?: CloudCpWorkspaceReviewScope;
	side?: CloudCpWorkspaceReviewSide;
	workspaceVersion?: string;
	expectedRevision?: string;
	commitSha?: string;
}

export interface CloudCpWorkspaceReviewRevisionResponse {
	path: string;
	side: CloudCpWorkspaceReviewSide;
	revision?: string;
	workspaceVersion: string;
	mediaType?: string;
	encoding?: string;
	size: number;
	exists: boolean;
	binary: boolean;
	truncated: boolean;
	content: string;
}

export interface CloudCpWorkspaceReviewTreeResponse {
	path: string;
	entries: Array<{
		name: string;
		path: string;
		type: "file" | "dir";
		status?: CloudCpWorkspaceReviewStatus;
		hasChanges?: boolean;
		size?: number;
		binary?: boolean;
	}>;
	truncated: boolean;
}

export interface CloudCpWorkspaceReviewSearchQuery {
	query: string;
	cursor?: string;
	limit?: number;
	/** "path": ranked paths only; an older control plane refuses it (400). */
	mode?: "content" | "path";
}

export interface CloudCpWorkspaceReviewSearchResponse {
	query: string;
	results: Array<Pick<CloudCpWorkspaceReviewFileSummary, "path" | "status" | "size" | "binary" | "fileFingerprint"> & {
		/** With mode "content": the matching lines, 1-based. */
		matches?: Array<{ line: number; text: string }>;
	}>;
	nextCursor?: string;
	truncated: boolean;
}

export interface CloudCpWorkspaceReviewWriteRequest {
	path: string;
	content: string;
	expectedFileFingerprint: string;
}

export interface CloudCpWorkspaceReviewWriteResponse {
	path: string;
	content: string;
	size: number;
	fileFingerprint: string;
	workspaceVersion: string;
}

/** One branch-menu row of `GET workspace/branches`. */
export interface CloudCpWorkspaceBranch {
	/** `pull_request`: one of the session's PRs whose source branch is not listed as a branch. */
	kind: "local" | "remote" | "pull_request";
	/** The branch (a remote one as `origin/<name>`), or the PR's source branch; "" for a detached HEAD. */
	name: string;
	tipSha: string;
	updatedAt?: string;
	checkedOut: boolean;
	detached?: boolean;
	isDefault: boolean;
	/** Also set on a local or remote row that is a PR's source branch. */
	prNumber?: number;
	prUrl?: string;
	prTitle?: string;
}

export interface CloudCpWorkspaceBranchesResponse {
	supported: boolean;
	defaultBranch?: string;
	/** More than the 200 rows listed exist. */
	truncated: boolean;
	branches: CloudCpWorkspaceBranch[];
}

/** `GET workspace/history`: one of `branch` or `prNumber`. */
export type CloudCpWorkspaceHistoryQuery = Pick<CloudCpWorkspaceReviewView, "branch" | "prNumber" | "sourceUrl">;

export interface CloudCpWorkspaceViewInfo {
	kind: "branch" | "pull_request";
	/** The branch, or `#<number>` for a PR. */
	name: string;
	tipSha: string;
	baseSha?: string;
	baseRef?: string;
	/** `recent`: a default branch's newest 50 first-parent commits. */
	rangeMode: "since_base" | "recent";
}

export interface CloudCpWorkspaceHistoryResponse {
	view: CloudCpWorkspaceViewInfo;
	/** Newest first, at most 250. */
	commits: CloudCpWorkspaceReviewCommit[];
	commitsTruncated: boolean;
	rangeSummary?: { files: number; additions: number; deletions: number };
}

/** `POST workspace/history/selection`: the files picked commits of a view change together. */
export interface CloudCpWorkspaceCommitSelectionRequest extends Omit<CloudCpWorkspaceReviewView, "commitShas"> {
	/** Empty reads the view's whole range. */
	commitShas: string[];
	workspaceVersion?: string;
}

export interface CloudCpWorkspaceCommitConflict {
	commitSha: string;
	paths: string[];
	reason: "conflict" | "unsupported_history";
}

export interface CloudCpWorkspaceCommitSelectionResponse {
	tipSha: string;
	baseSha?: string;
	contiguous: boolean;
	combinable: boolean;
	/** Why picks do not combine: the commit that did not apply, as a SHA or the daemon's conflict shape. */
	conflict?: string | CloudCpWorkspaceCommitConflict;
	files: CloudCpWorkspaceReviewFileSummary[];
	summary: { files: number; additions: number; deletions: number };
	truncated: boolean;
}

/** `POST conversation/file-references/resolve`: a sent chat reference, plus the sibling repository it names. */
export type CloudCpFileReferenceResolveRequest = ChatFileReference & { repository?: string };

/** Where a sent chat reference's lines are now. */
export type CloudCpFileReferenceResolution = FileAnnotationResolution & {
	state: "unchanged" | "changed" | "unavailable" | "moved";
	reason?: "truncated" | "snapshot_changed" | "ambiguous" | "range_changed" | "renamed" | "incomplete_source";
};

/** One pull request on a children listing (GET .../sessions/{id}/children). */
export interface CloudCpSessionPullRequest {
	url: string;
	number: number;
	state: "draft" | "open" | "merged" | "closed";
	ci: string;
	review: string;
	mergeability: string;
	failingChecks?: Array<{
		name: string;
		status: "failed" | "cancelled";
		conclusion: string;
		url?: string;
	}>;
	/** Always false today: the control plane does not track unresolved comments yet. */
	reviewComments: boolean;
	sourceBranch?: string;
	targetBranch?: string;
	updatedAt: string;
}

/** A child session as listed under its orchestrator, with its pull requests. */
export interface CloudCpSessionChild extends CloudCpSession {
	prs: CloudCpSessionPullRequest[];
}

export interface CloudCpSessionChildrenResponse {
	items: CloudCpSessionChild[];
	page: CloudCpPageInfo;
}

// ---------------------------------------------------------------------------
// Pull requests and AO reviews (`pull_request_handlers.go`)
// ---------------------------------------------------------------------------

export interface CloudCpPullRequestOpener {
	name: string;
	githubLogin?: string;
	avatarUrl?: string;
}

/**
 * Whether the person AO merges a pull request as may merge it, and where:
 * permission is their GitHub permission on its repository (write covers
 * maintain and admin; read covers triage), via is ao (AO merges it as them),
 * github (only on GitHub: AO can't write there as them, for example its
 * GitHub App isn't installed) or none (a maintainer has to merge it).
 */
export interface CloudCpPullRequestMergeAccess {
	permission: "write" | "read" | "unknown";
	via: "ao" | "github" | "none";
}

/** A pull request's details the PR tab reads, in local AO's SessionPRSummary shapes. */
export interface CloudCpPullRequestDetails {
	description: string;
	descriptionTruncated: boolean;
	labels: Array<{ name: string; color?: string }>;
	requestedReviewers: Array<{ login: string; avatarUrl?: string; isTeam?: boolean }>;
	commits: Array<{ sha: string; headline: string; author?: string; committedAt?: string }>;
	commitCount: number;
	conversation: Array<{ id: string; author: string; isBot: boolean; body: string; url?: string; createdAt?: string }>;
	createdAt?: string;
	checks: Array<{ name: string; status: "unknown" | "queued" | "in_progress" | "passed" | "failed" | "skipped" | "cancelled"; url?: string }>;
	threads: Array<{ id: string; path?: string; line?: number; resolved: boolean; comments: Array<{ id: string; author: string; isBot: boolean; body: string; url?: string }> }>;
	detailsObservedAt: string;
}

export interface CloudCpPullRequestSummary {
	url: string;
	htmlUrl?: string;
	number: number;
	title: string;
	state: "draft" | "open" | "merged" | "closed";
	provider: string;
	repository: string;
	author: string;
	authorAvatarUrl?: string;
	/** The person behind a pull request the AO GitHub App opened for them. */
	openedBy?: CloudCpPullRequestOpener;
	/** Who may merge it, and where; absent from an older control plane. */
	mergeAccess?: CloudCpPullRequestMergeAccess;
	sourceBranch: string;
	targetBranch: string;
	headSha: string;
	additions: number;
	deletions: number;
	changedFiles: number;
	ci: {
		state: "unknown" | "pending" | "passing" | "failing";
		failingChecks: Array<{
			name: string;
			status: "failed" | "cancelled";
			conclusion: string;
			url?: string;
		}>;
	};
	review: {
		decision: "none" | "approved" | "changes_requested" | "review_required";
		hasUnresolvedHumanComments: boolean;
		unresolvedBy: Array<{
			reviewerId: string;
			count: number;
			links: Array<{ url?: string; reviewId?: string; file?: string; line?: number; body?: string; autoInjectReview: boolean }>;
			reviewUrl?: string;
			isBot?: boolean;
		}>;
		resolvedBy: Array<{
			reviewerId: string;
			count: number;
			links: Array<{ url?: string; reviewId?: string; file?: string; line?: number; body?: string; autoInjectReview: boolean }>;
			reviewUrl?: string;
			isBot?: boolean;
		}>;
		reviews: Array<{
			reviewerId: string;
			verdict: "none" | "approved" | "changes_requested" | "review_required";
			body?: string;
			reviewUrl?: string;
			submittedAt: string;
			isBot?: boolean;
			autoInjectReview: boolean;
		}>;
	};
	mergeability: {
		state: "unknown" | "mergeable" | "conflicting" | "blocked" | "unstable";
		reasons: string[];
		pullRequestUrl: string;
		conflictFiles: Array<{ path: string; url?: string }>;
	};
	stateChangedAt?: string;
	createdAt?: string;
	updatedAt: string;
	observedAt: string;
	ciObservedAt: string;
	reviewObservedAt: string;
}

export interface CloudCpSessionPullRequestsResponse {
	sessionId: string;
	pullRequests: CloudCpPullRequestSummary[];
	/** Pull requests the session's agent reported that AO does not track; absent from an older control plane. */
	linkedPullRequests?: CloudCpLinkedPullRequest[];
}

/** A GitHub pull request a cloud session's agent reported that AO does not track. */
export interface CloudCpLinkedPullRequest {
	url: string;
	/** owner/name */
	repository: string;
	number: number;
}

export type CloudCpAOReviewRunStatus = "running" | "complete" | "delivered" | "failed" | "cancelled";
export type CloudCpAOReviewVerdict = "" | "approved" | "changes_requested";
export type CloudCpAOReviewState = "needs_review" | "running" | "up_to_date" | "changes_requested" | "ineligible";

export interface CloudCpAOReviewRun {
	id: string;
	reviewId: string;
	sessionId: string;
	batchId: string;
	harness: string;
	triggerSource: "manual" | "auto";
	pullRequestUrl: string;
	targetSha: string;
	status: CloudCpAOReviewRunStatus;
	verdict: CloudCpAOReviewVerdict;
	body: string;
	providerReviewId: string;
	reviewerTerminalId?: string;
	/** "chat" for a review that runs as a Chat conversation (an older control plane omits it). */
	interfaceMode?: "chat";
	createdAt: string;
	deliveredAt?: string;
	autoInjectReview: boolean;
}

/** The reviewer conversation a Cloud session shows: its newest review that runs in Chat. */
export interface CloudCpReviewerSurface {
	mode: "chat";
	/** The review run whose conversation this is. */
	reviewId: string;
	harness: string;
}

export interface CloudCpPRReviewState {
	pullRequestUrl: string;
	pullRequestNumber: number;
	title: string;
	targetSha: string;
	status: CloudCpAOReviewState;
	latestRun?: CloudCpAOReviewRun;
	previousRun?: CloudCpAOReviewRun;
}

export interface CloudCpSessionReviewState {
	sessionId: string;
	reviewerHandleId?: string;
	reviewerHarness?: string;
	/** The session's own reviewer model for reviewerHarness; empty inherits the project's reviewer. */
	reviewerModel?: string;
	/** The session's own reviewer effort for reviewerHarness; empty inherits the project's reviewer. */
	reviewerEffort?: string;
	/** What an empty reviewerModel runs with; empty is the agent's default. Absent from older control planes. */
	inheritedReviewerModel?: string;
	/** What an empty reviewerEffort runs with; empty is the model's default. Absent from older control planes. */
	inheritedReviewerEffort?: string;
	availableReviewerHarnesses: string[];
	reviews: CloudCpPRReviewState[];
	runs: CloudCpAOReviewRun[];
	/** Absent from an older control plane, whose reviews all run in a terminal. */
	reviewerSurface?: CloudCpReviewerSurface;
}

export interface CloudCpHarnessStatus {
	harness: import("../../../../../packages/cloud-client/src/schema").components["schemas"]["CloudReviewerHarness"];
	status: "missing" | "ready" | "failed";
	version?: string;
	error?: string;
}

export interface CloudCpHarnessInspectResponse {
	harnesses: CloudCpHarnessStatus[];
}

// ---------------------------------------------------------------------------
// Harness versions (`harness_version_handlers.go`)
// ---------------------------------------------------------------------------

/** The harnesses whose CLI release AO Cloud manages for an organization. */
export type CloudCpManagedHarness = "claude-code" | "codex" | "cursor";

/**
 * One harness as an organization's new Cloud sessions run it. `plan`,
 * `advisory` and `job` are the local daemon's AgentInstallPlan,
 * AgentUpdateAdvisory and InstallJob shapes, so AO Cloud is shown with the
 * code that shows a computer's harnesses.
 */
export interface CloudCpHarnessVersion {
	agentId: CloudCpManagedHarness;
	/** The release AO tested and its images bake. */
	defaultVersion: string;
	/** The newer release the organization chose in its place; absent while it runs the default. */
	selectedVersion?: string;
	/** A release the organization chose that AO's tested release has since caught up with; new sessions run `defaultVersion`. */
	supersededVersion?: string;
	plan: {
		agentId: string;
		automatic: boolean;
		available: boolean;
		documentationUrl: string;
		method: string;
		methods: Array<{
			id: string;
			label: string;
			available: boolean;
			recommended: boolean;
			reinstallAvailable: boolean;
			/** False for a caller who may not change the version; updateReason says why. */
			updateAvailable: boolean;
			updateReason?: string;
		}>;
	};
	advisory: {
		agentId: string;
		checkedAt: string;
		/** The release new sessions run. */
		currentVersion?: string;
		/** The newest release the publisher has. */
		latestVersion?: string;
		maintenanceMethod?: string;
		source?: string;
		reason?: "lookup_failed" | "build_unordered";
		status: "unknown" | "current" | "behind_latest" | "ahead_of_latest";
	};
	/** The latest install of the chosen release a session's worker reported; absent before any. */
	job?: {
		target: string;
		/** failed: that session ran the AO-tested release instead. */
		status: "succeeded" | "failed";
		method?: string;
		error?: string;
		output?: string;
		startedAt?: string;
		finishedAt?: string;
		updatedAt?: string;
	};
	/** Tools the harness's sessions run besides its CLI (Claude Code's Chat adapter), always at the release AO tested. Read-only. */
	components?: Array<{ tool: string; version: string; defaultVersion: string }>;
}

/** GET /orgs/{orgId}/harness-versions. */
export interface CloudCpHarnessVersionsResponse {
	/** The caller administers the organization, so may change the versions. */
	editable: boolean;
	agents: CloudCpHarnessVersion[];
}

// ---------------------------------------------------------------------------
// Data retention (GET/PUT /me/data-retention)
// ---------------------------------------------------------------------------

/**
 * How long the signed-in user's Cloud sessions and their conversation content
 * are kept: every session they started, in any organization, team sessions
 * included. A session older than `retentionDays`, counted from its creation,
 * has its content deleted once it has ended (a running session is never ended
 * for it). Each user sets their own.
 */
export interface CloudCpDataRetention {
	retentionDays: number;
	/** The deployment's default period; always one of `options`. */
	defaultDays: number;
	/**
	 * True while the user has no period of their own and follows `defaultDays`.
	 * Absent from a control plane that predates going back to the default.
	 */
	followsDefault?: boolean;
	/** The periods the user may choose, in days, ascending. */
	options: number[];
	/** When the user last chose the period; null while they never chose one. */
	updatedAt: string | null;
	/**
	 * False while the deployment only records what retention would remove and
	 * removes nothing. Absent from a control plane that does not say.
	 */
	enforced?: boolean;
}

/** PUT /me/default-interface: the user's current default worker session interface. */
export interface CloudCpPutDefaultInterfaceRequest {
	interfaceMode: CloudCpInterfaceMode;
}

/** PUT /me/data-retention. */
export interface CloudCpPutDataRetentionRequest {
	/** One of `options`, or null to follow the deployment's default again. */
	retentionDays: number | null;
	/** Only count the sessions the period would delete; change nothing. */
	dryRun?: boolean;
}

/** The retention as stored (unchanged by a dry run) and what the requested period deletes. */
export interface CloudCpDataRetentionChange extends CloudCpDataRetention {
	/** The user's sessions older than the requested period whose content is not deleted yet. */
	sessionsToDelete: number;
}

/** GET /me/profile: the signed-in person's name and picture, as Cloud shows them. */
export interface CloudCpProfile {
	id: string;
	email: string;
	/** The name Cloud shows: the person's own, or the sign-in provider's. */
	displayName: string;
	providerDisplayName: string;
	/** True while the person chose a name of their own. */
	displayNameCustom: boolean;
	avatarUrl: string | null;
	avatarSource: "uploaded" | "provider" | "none";
	avatarUpload: {
		/** False when the control plane stores no pictures. */
		enabled: boolean;
		maxBytes: number;
		/** The most pixels on each side. */
		maxDimension: number;
		contentTypes: string[];
	};
}

/** An organization deleting the account deletes, leaves or is blocked by. */
export interface CloudCpAccountDeletionOrganization {
	id: string;
	displayName: string;
	kind: string;
	role: string;
	/** The organization is deleted with the account and its subscription is canceled. */
	subscriptionCanceled?: boolean;
	/** The others in an organization the account is the only owner of. */
	otherMembers?: number;
}

/** GET /me/deletion: what deleting the account deletes, and what blocks it. */
export interface CloudCpAccountDeletionPreview {
	/** What the person types to confirm: their email. */
	confirmation: string;
	organizationsDeleted: CloudCpAccountDeletionOrganization[];
	organizationsLeft: CloudCpAccountDeletionOrganization[];
	blockers: CloudCpAccountDeletionOrganization[];
	sessions: number;
	personalSkills: number;
	/**
	 * True until the person has signed in within the last few minutes, which
	 * deleting requires. Absent from a control plane that does not require it.
	 */
	reauthenticationRequired?: boolean;
}

/** POST /me/deletion's answer: deleted, or deleted with cleanup still running. */
export interface CloudCpAccountDeletion {
	status: "deleted" | "finishing";
	deletedAt: string;
}
export interface CloudCpListSessionsQuery extends CloudCpListQuery {
	/** Restrict the listing to one project. */
	projectId?: string;
}

/** GET /orgs/{orgId}/sessions/{sessionId}/move/preview: what move/export would push now. */
export interface CloudCpMovePreviewResponse {
	branch: string;
	/** untracked marks a file git did not track in the sandbox; absent from a control plane that does not say. */
	changes: { path: string; status: "added" | "modified" | "deleted"; untracked?: boolean; repository?: string }[];
	repositories?: { repoKey: string; url: string; directory: string; main?: boolean; changed?: boolean }[];
	/** The Claude Code conversation the move would carry; bytes count its sidecar folder too. */
	transcript?: { bytes: number; subagents?: number };
	/** Files in none of the session's repositories, deleted with it; paths names the first ones and id stands for exactly these. */
	looseFiles?: { id: string; total: number; paths: string[] };
	/** The session's artifact files, as the control plane last synced them; absent from an older one. */
	artifacts?: { files: number; bytes: number };
}

/** POST /orgs/{orgId}/sessions/{sessionId}/move/export: the pushed branch, in the shape an AO daemon's move/import takes. */
export interface CloudCpMoveExportResponse {
	/** The export this answers. */
	moveId?: string;
	manifest: {
		sourceSessionId: string;
		sourceLabel: string;
		repoKey: string;
		branch: string;
		tip: string;
		wip: boolean;
		harness: string;
		model?: string;
		displayName?: string;
		/** The session's approval mode (in Chat, its last turn's); absent from a control plane that does not carry it. */
		permissions?: "default" | "accept-edits" | "auto" | "bypass-permissions";
		/** The interface the session was in; absent from an older control plane. */
		interface?: "chat" | "terminal";
		/** The GitHub issue intake started the session for, as owner/repo#N. */
		issueId?: string;
		/** URLs of the session's open pull requests. */
		pullRequests?: string[];
		repositories?: { repoKey: string; url: string; directory: string; main?: boolean; tip?: string; wip?: boolean }[];
	};
	handoffNote: string;
	/** Base64 gzip, as move/import takes it. Absent for another agent or when none was captured. */
	transcript?: { agentSessionId: string; projectDir: string; transcriptGzip: string; sidecarGzip?: string };
	/** The session's artifact files, which are not on the branch. complete is false when the last changes may be missing. Listed because the client asks with copyArtifacts; absent from an older control plane or one that keeps no artifacts. */
	artifacts?: { complete: boolean; files: { path: string; size: number; sha256: string; modifiedAt: string; registered: boolean }[] };
}

/** A move export AO Cloud's worker is still on (202): ask again with moveId after retryAfterMs. */
export interface CloudCpMoveExportRunning {
	status: "running";
	moveId: string;
	/** The agent is stopped and the branch may already be pushed. */
	branchMayBePushed?: boolean;
	message?: string;
	retryAfterMs?: number;
}

/** What move/export, or its GET, answers: the move, or the export still running. */
export type CloudCpMoveExportResult = CloudCpMoveExportResponse | CloudCpMoveExportRunning;

/** DELETE /orgs/{orgId}/sessions/{sessionId} responds 202: teardown is reconciler-owned. */
export interface CloudCpSessionDeletedResponse {
	session: {
		id: string;
		desiredState: string;
	};
	/** Whether the session's artifact files were deleted. */
	artifactsDeleted?: boolean;
}

/** POST /orgs/{orgId}/sessions/{sessionId}/resume accepts user resume intent. */
export interface CloudCpResumeSessionResponse {
	session: {
		id: string;
		sandboxProvider: string;
		desiredState: string;
		observedState: string;
	};
}

/**
 * POST /orgs/{orgId}/sessions/{sessionId}/restore responds 202: a deleted
 * session is re-provisioned with its conversation and work intact, and the
 * reconciler owns bringing it back — the response only echoes the new intent.
 */
export interface CloudCpRestoreSessionResponse {
	session: {
		id: string;
		desiredState: string;
	};
}

/** GET /orgs/{orgId}/sessions/{sessionId}/fork-options. */
export type CloudCpSessionForkOptions = SessionForkOptions;

/** POST /orgs/{orgId}/sessions/{sessionId}/forks responds 201 with the new session. */
export interface CloudCpForkSessionResponse {
	session: CloudCpSession;
	textHandoff: boolean;
}

// ---------------------------------------------------------------------------
// Chat events (`event_handlers.go`)
// ---------------------------------------------------------------------------

/** POST /orgs/{orgId}/sessions/{sessionId}/messages (requires an Idempotency-Key header). */
export interface CloudCpSendMessageRequest {
	/** 1-65536 bytes; may be empty when the message carries attachments. */
	text: string;
	/** Files uploaded to the session (POST .../attachments) that the message carries. */
	attachmentIds?: string[];
	model?: string;
	reasoningEffort?: string;
	/** Run the turn on the model's faster tier; sent only for a model with supportsFast. */
	fastMode?: boolean;
	/** Per-turn permission mode, capped by the session and share grant. */
	mode?: "read-only" | "standard" | "trusted";
	approvalMode?: "default" | "accept-edits" | "auto" | "bypass-permissions";
	/**
	 * The composer lease grant the sender holds in a shared session. Omitted,
	 * the message is accepted only while nobody holds the lease and nobody is
	 * waiting for it; otherwise it fails with 409 COMPOSER_LOCKED.
	 */
	composerEpoch?: number;
	/** How the message reads in the transcript when `text` carries quotes or file captures inlined for the agent. */
	displayText?: string;
	/** The quotes and file captures the message attaches, as the transcript shows them (at most 64 blocks). */
	content?: Array<{ type: string }>;
	/** The people and teams the message notifies (at most 20); the agent reads only `text`. */
	mentions?: CloudCpMentionToken[];
	/** Continues the turn a Stop interrupted (offering turn-continue); else 409 CONTINUATION_UNAVAILABLE. */
	continuation?: boolean;
}

/** POST /orgs/{orgId}/sessions/{sessionId}/turns/{turnId}/steer. */
export interface CloudCpSteerTurnRequest {
	text: string;
	composerEpoch?: number;
	/** The people and teams the guidance notifies (at most 20); the agent reads only `text`. */
	mentions?: CloudCpMentionToken[];
}

export interface CloudCpChatSkill {
	name: string;
	displayName: string;
	description?: string;
	inputHint?: string;
	/** agent, repo, ao or user. */
	source?: string;
}

export interface CloudCpChatSkillsResponse {
	skills: CloudCpChatSkill[];
}

export interface CloudCpPersonalSkill {
	folder: string;
	name: string;
	description: string;
	source: "laptop" | "cloud";
	/** The computer that uploaded a laptop skill. */
	device: string | null;
	hash: string;
	bytes: number;
	files: number;
}

export interface CloudCpPersonalSkillLibrary {
	enabled: boolean;
	/** Organizations besides the personal one whose sessions also get the skills. */
	orgIds: string[];
	preloadCount: number;
	usedBytes: number;
	limitBytes: number;
	maxSkills: number;
	skills: CloudCpPersonalSkill[];
}

export interface CloudCpChatModelsResponse {
	/** What Cloud starts a new session on when nobody named a model; absent from a control plane that applies none. */
	newSessionDefault?: { model: string; reasoningEffort?: string };
	modes?: string[];
	unavailableModels?: CloudCpChatModelsResponse["models"];
	model?: string;
	reasoningEffort?: string;
	models: Array<{
		id: string;
		displayName: string;
		description?: string;
		default: boolean;
		efforts?: string[];
		defaultEffort?: string;
		/**
		 * The approval modes a turn on this model can run, as its provider offers
		 * them. Absent from an older worker: every mode the session allows is offered.
		 */
		approvalModes?: Array<"default" | "accept-edits" | "auto" | "bypass-permissions">;
		/**
		 * The model the account's provider listed behind this entry: its own ID,
		 * or the model an alias such as "opus" resolves to. Absent when the
		 * provider did not confirm it for the account, or from an older worker.
		 */
		providerId?: string;
		/**
		 * On a session's own list, a model its worker added only so the session
		 * keeps its own selection; the account's provider did not list it.
		 */
		sessionOnly?: boolean;
		supportsFast?: boolean;
	}>;
	/**
	 * Where a new task's catalog came from: a Cloud worker running this CLI
	 * version with the user's current credential, or the models the control
	 * plane's pinned CLI version supports. Absent from a session's own list,
	 * which that session's worker reported.
	 */
	source?: "worker" | "release";
	/** The harness CLI version the list is for. */
	cliVersion?: string;
	/**
	 * On a session's own list, whether its worker listed the models for the
	 * signed-in account rather than from the CLI's built-in list.
	 */
	accountListed?: boolean;
	/** On a session's own list, whether its worker marks the models it added for the session (sessionOnly). */
	sessionOnlyMarked?: boolean;
}

export interface CloudCpClientEvent {
	sessionId: string;
	sequence: number;
	type: string;
	/** Raw event payload (Go `json.RawMessage`); shape depends on `type`. */
	payload: unknown;
	createdAt: string;
}

export interface CloudCpSendMessageResponse {
	event: CloudCpClientEvent;
}

/** POST /orgs/{orgId}/sessions/{sessionId}/turns/{turnId}/cancel responds 202. */
export interface CloudCpCancelTurnResponse {
	ok: boolean;
}

/** POST steering response; guidance for the active turn was accepted. */
export interface CloudCpSteerTurnResponse {
	event: CloudCpClientEvent;
}

/**
 * POST /orgs/{orgId}/sessions/{sessionId}/turns/{turnId}/edit: a queued
 * message's new text and every file it keeps (offering feature queued-edit).
 */
export interface CloudCpEditQueuedMessageRequest {
	/** At most 65536 bytes; may be empty when the message carries attachments. */
	text: string;
	/** Files uploaded to the session that the edited message carries; one left out is dropped. */
	attachmentIds?: string[];
}

/** The chat.user_message_edited event the edit appended. */
export interface CloudCpEditQueuedMessageResponse {
	event: CloudCpClientEvent;
}

export interface CloudCpChatBranches {
	/** "main" until a message is edited. */
	activeBranchId: string;
	/** The conversation leaves these turns' events out. */
	hiddenTurnIds: string[];
	branchPoints: Array<{ turnId: string; position: number; total: number; previousBranchId?: string; nextBranchId?: string }>;
}

export interface CloudCpRerunEditedMessageResponse {
	event: CloudCpClientEvent;
	branchId: string;
}

export interface CloudCpChatEventsQuery {
	/** Replay events with sequence strictly greater than this (0-9007199254740991). */
	after?: number;
	/** Page size, 1-500 (control-plane default: 100). */
	limit?: number;
	/**
	 * Only these event types, sent as one comma-separated `types` parameter.
	 * An older control plane ignores it (and returns every type) or refuses
	 * it with 400; callers filter the page themselves either way.
	 */
	types?: readonly string[];
	/**
	 * Read back from this sequence instead of forward from `after`: the newest
	 * `limit` events below it (and above `after`, which must be lower), extended
	 * back once to where their turns start. 9007199254740991 reads the newest
	 * page. An older control plane ignores it and reads forward; its page then
	 * has no `hasOlder`.
	 */
	before?: number;
	/** With `before` only: only events created at or after this ISO time. */
	since?: string;
}

/** GET /orgs/{orgId}/sessions/{sessionId}/chat-events */
export interface CloudCpChatEventsResponse {
	events: CloudCpClientEvent[];
	hasMore: boolean;
	nextAfter: number;
	/** Only on a page read with `before`: older events remain above `after`. */
	hasOlder?: boolean;
	/** Only on a page read with `before`: the `before` of the next older page. */
	nextBefore?: number;
}

/** POST /orgs/{orgId}/sessions/{sessionId}/chat/prompt-suggestion */
export interface CloudCpPromptSuggestionRequest {
	/** The settled turn the suggestion follows; echoed back. */
	turnId: string;
	/** The conversation's most recent text messages (at most 8), oldest first. */
	messages: { role: "user" | "assistant"; text: string }[];
}

export interface CloudCpPromptSuggestionResponse {
	turnId: string;
	/** Empty when there is no clear next step. */
	prompt: string;
}

// ---------------------------------------------------------------------------
// Terminal tickets (`terminal_handlers.go`)
// ---------------------------------------------------------------------------

export type CloudCpTerminalKind = "workspace" | "agent";

/** POST /orgs/{orgId}/sessions/{sessionId}/terminal-ticket */
export interface CloudCpTerminalTicketRequest {
	kind: CloudCpTerminalKind;
	/** Reviewer terminal ID or pending Cloud pane request ID. */
	terminalId?: string;
}

export interface CloudCpTerminalTicketResponse {
	/** Single-use ticket redeemed by the `/api/cloud/v1/terminal` WebSocket upgrade. */
	ticket: string;
	/** Seconds until the ticket expires. */
	expiresIn: number;
	scopes: string[];
}

// ---------------------------------------------------------------------------
// Provider connections (`provider_handlers.go`)
// ---------------------------------------------------------------------------

/** Coding-agent providers the control plane accepts (`validAgentProvider`). */
export type CloudCpAgentProvider = "claude-code" | "codex" | "cursor" | "opencode" | "agy";

/**
 * Credential types by provider (`validAgentCredentialType`):
 * claude-code accepts "api_key" | "oauth_token"; codex accepts
 * "api_key" | "access_token" | "auth_json" (the opaque result of a
 * ChatGPT subscription login); cursor accepts "api_key"; opencode accepts
 * "auth_json" (its multi-provider auth document; no single api-key env var).
 */
export interface CloudCpPutAgentConnectionRequest {
	credentialType: string;
	/** Raw credential secret; validated then stored encrypted, never echoed back. */
	secret: string;
}

export interface CloudCpProviderConnection {
	id: string;
	provider: string;
	label: string;
	config: Record<string, unknown>;
	validationState: string;
	validatedAt?: string;
	createdAt: string;
	updatedAt: string;
}

/** GET /me/providers */
export interface CloudCpProviderConnectionsResponse {
	providerConnections: CloudCpProviderConnection[];
}

/** PUT /me/providers/{agent} */
export interface CloudCpProviderConnectionResponse {
	providerConnection: CloudCpProviderConnection;
}

// ---------------------------------------------------------------------------
// Coding-agent accounts (`agent_account_handlers.go`), when /me reports
// agentAccounts: each login or key is an account; the default one runs new
// sessions, and a session can move to another of its agent's accounts.
// ---------------------------------------------------------------------------

export type CloudCpAgentAccount = CloudAgentAccount;
export type CloudCpAddAgentAccountRequest = AddAgentAccountInput;
export type CloudCpUpdateAgentAccountRequest = RenameAgentAccountInput;
export type CloudCpSessionAgentAccount = SessionAgentAccount;

/** GET /me/agent-accounts */
export interface CloudCpAgentAccountsResponse {
	agentAccounts: CloudCpAgentAccount[];
}

export type CloudCpTokenCounts = CloudTokenCounts;
export type CloudCpTokenUsageByModel = CloudTokenUsageByModel;
export type CloudCpAgentAccountTokenUsage = CloudAgentAccountTokenUsage;

/** GET /me/agent-accounts/token-usage: each account's model tokens in [since, until), by the hour. */
export interface CloudCpAgentAccountTokenUsageResponse {
	since: string;
	until: string;
	agentAccountTokenUsage: CloudCpAgentAccountTokenUsage[];
}

export type CloudCpTokenUsageHour = CloudTokenUsageHour;

/** GET /me/token-usage/hours: every hourly row of the caller's accounts' usage in [since, until), per session and model. */
export interface CloudCpTokenUsageHoursResponse {
	since: string;
	until: string;
	tokenUsageHours: CloudCpTokenUsageHour[];
}

/** A subscription account's plan usage, as its latest reading reported it. */
export type CloudCpAgentAccountLimits = CloudAgentAccountLimits;
export type CloudCpAgentAccountLimitWindow = CloudAgentAccountLimitWindow;

/** GET /me/agent-accounts/limits */
export interface CloudCpAgentAccountLimitsResponse {
	agentAccountLimits: CloudCpAgentAccountLimits[];
}

/** POST /me/agent-accounts and the account's own routes. */
export interface CloudCpAgentAccountResponse {
	agentAccount: CloudCpAgentAccount;
}

/** PUT /orgs/{orgId}/sessions/{sessionId}/agent-account */
export interface CloudCpSwitchSessionAgentAccountRequest {
	accountId: string;
	policy?: "drain" | "interrupt";
}

/** GET /me/github/repos */
export interface CloudCpGitHubRepo {
	name: string;
	fullName: string;
	private: boolean;
	defaultBranch: string;
	cloneUrl: string;
}

export interface CloudCpGitHubReposResponse {
	repos: CloudCpGitHubRepo[];
}

// ---------------------------------------------------------------------------
// GitHub App connect flow (github_handlers.go)
//
// The secure, hosted GitHub connection: the control plane owns the GitHub App
// client id and secret, builds the install/authorize URL, catches the redirect
// on its own callback, and stores the installation. The desktop only opens the
// URL and polls for completion, then lists the App's repositories and creates a
// project from one. No GitHub secret ever reaches the desktop.
// ---------------------------------------------------------------------------

/** POST /orgs/{orgId}/github/installations/start */
export interface CloudCpStartGitHubInstallationResponse {
	installationUrl: string;
	expiresAt: string;
}

export interface CloudCpGitHubInstallation {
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
	/** Needs the signed-in person to authorize GitHub again (connect then opens GitHub's authorization page). */
	userAuthorizationRequired?: boolean;
}

/** GET /orgs/{orgId}/github/installations */
export interface CloudCpGitHubInstallationsResponse {
	installations: CloudCpGitHubInstallation[];
}

/** POST /orgs/{orgId}/github/installations/{installationId}/sync */
export interface CloudCpSyncGitHubInstallationResponse {
	installation: CloudCpGitHubInstallation;
}

export interface CloudCpGitHubUserInstallation {
	githubInstallationId: string;
	accountLogin: string;
	accountType: string;
	repositorySelection: string;
	canCreateRepository: boolean;
	unavailableReason?: string;
}

/** GET /github/user */
export interface CloudCpGitHubUserConnection {
	connected: boolean;
	login?: string;
	avatarUrl?: string;
	installations: CloudCpGitHubUserInstallation[];
	lastSyncedAt?: string;
}

/** One repository an installation grants access to (GET /orgs/{orgId}/github/repositories). */
export interface CloudCpGitHubAppRepository {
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
}

export interface CloudCpGitHubRepositoriesPage {
	items: CloudCpGitHubAppRepository[];
	page: CloudCpPageInfo;
}

/**
 * POST /orgs/{orgId}/github/projects. `config` is stored verbatim on the
 * project; nest the coder dev-kit config under a `coder` key to attach a
 * template/size/startup/extra repos (the control plane reads `config.coder`).
 */
export interface CloudCpCreateGitHubProjectRequest {
	githubRepositoryId: string;
	displayName?: string;
	config?: Record<string, unknown>;
}

/**
 * POST /orgs/{orgId}/github/repositories: an empty private repository for a
 * local folder, made in an account the org's GitHub App installation covers,
 * and granted to the org. `owner` picks the account when several are
 * connected (422 repository_owner_required without it).
 */
export interface CloudCpCreateGitHubRepositoryRequest {
	name: string;
	owner?: string;
	description?: string;
}

export interface CloudCpCreateGitHubRepositoryResponse {
	repository: CloudCpGitHubAppRepository;
	/** False when an empty repository with that name already existed and was connected. */
	created: boolean;
	/**
	 * The repository's push-only git endpoint, relative to the control plane
	 * (/api/cloud/v1/orgs/{orgId}/github/git/<owner>/<name>.git). It takes only
	 * pushes that create branches; the desktop pushes from the main process.
	 */
	pushPath: string;
}

/** A billing plan's limits, from the plan's Stripe product metadata. */
export interface CloudCpPlanLimits {
	plan: string;
	maxActiveSandboxes: number;
	maxRunningSandboxes?: number;
	orchestratorSlots: number;
	windowHours: number;
	windowSessionHours: number;
	weeklySessionHours: number;
	manualResetsPerMonth: number;
}

/** Usage against the plan, in session-minutes of running sandbox time. */
export interface CloudCpBillingUsage {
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
}

/** One local day of an org's session hours. */
export interface CloudCpDailySessionHours {
	/** The local day, YYYY-MM-DD. */
	date: string;
	sessionHours: number;
}

/** GET /orgs/{orgId}/billing/usage/daily */
export interface CloudCpDailyBillingUsage {
	timeZone: string;
	/** One entry per local day, oldest first, today last, zero for a day nothing ran. */
	days: CloudCpDailySessionHours[];
}

/** GET /orgs/{orgId}/billing */
export interface CloudCpBillingSummary {
	/** Stripe is configured on this deployment. */
	enabled: boolean;
	exempt: boolean;
	/** How the org pays; absent on a control plane that predates it. */
	billingMode?: CloudCpBillingMode;
	plan: string;
	subscriptionStatus?: string;
	entitled: boolean;
	currentPeriodEnd?: string;
	/** How often the subscription renews; absent without one and from older control planes (read as month). */
	billingInterval?: CloudCpBillingInterval;
	/** When a plan set to cancel ends and the org moves to Free; absent while it renews. */
	cancelAt?: string;
	limits?: CloudCpPlanLimits;
	usage?: CloudCpBillingUsage;
	/** Plans available for checkout, cheapest first. */
	plans?: CloudCpPlanOffer[];
	/**
	 * The free first hour of Orchestrator Cloud, once per person. Absent when
	 * the server has no allowance configured, and from older control planes.
	 */
	freeCloud?: CloudCpFreeCloud;
	/**
	 * What the upgrade suggestion and the quiet-cloud reminder are decided
	 * from; sent only while offering.nudges is on, for a self-serve org.
	 */
	nudgeSignals?: CloudCpNudgeSignals;
	/** The account's usage credits; absent from a control plane without them. */
	credits?: CloudCpCreditSummary;
}

/** The account's usage credits (one credit is one session-hour; amounts in credit-minutes). */
export interface CloudCpCreditSummary {
	enabled: boolean;
	balance: number;
	balanceMinutes: number;
	pendingMinutes: number;
	/** Runs on credits past the plan's usage limits. */
	overflowEnabled: boolean;
	low: boolean;
	nextExpiry?: string;
	nextExpiryMinutes?: number;
	/** What a top-up can buy now; absent when credits cannot be bought. */
	topUp?: CloudCpCreditTopUpOffer;
}

/** A top-up: whole credits from minCredits to maxCredits, each at unitAmount (minor units of currency). */
export interface CloudCpCreditTopUpOffer {
	minCredits: number;
	maxCredits: number;
	unitAmount: number;
	currency: string;
}

/** GET /public/free-cloud: the deployment's free first hour, read without signing in. */
export interface CloudCpPublicFreeCloud {
	/** The deployment offers the free first hour. */
	enabled: boolean;
	/** Working minutes it gives each person; 0 when it is not offered. */
	minutesTotal: number;
	/** A signed-out client may show Try Cloud (offering.nudges on, with tryCloud); absent when it may not. */
	tryCloud?: boolean;
}

/** GET /public/plans: the deployment's paid plans and prices, read without signing in. */
export interface CloudCpPublicPlans {
	/** The deployment sells plans through self-serve billing. */
	enabled: boolean;
	/** Cheapest first; empty when enabled is false. None carries trialDays. */
	plans: CloudCpPlanOffer[];
}

/** `freeCloud` on the billing summary: the one-time free working minutes. */
export interface CloudCpFreeCloud {
	/** The allowance is configured and this org's kind can use it. */
	enabled: boolean;
	/** This org can use free minutes right now: not entitled, and the person has not used the allowance elsewhere. */
	eligible: boolean;
	minutesTotal: number;
	minutesUsed: number;
	minutesLeft: number;
	exhausted: boolean;
	/** Free sandboxes pause after this many idle minutes and stop counting. */
	idlePauseMinutes: number;
}

export interface CloudCpCreditEntry {
	id: string;
	kind: "grant" | "purchase" | "debit" | "adjustment" | "expiry";
	amountMinutes: number;
	amount: number;
	balanceAfterMinutes: number;
	createdAt: string;
	usageKind?: "byoc" | "overflow";
	note?: string;
}

export interface CloudCpCreditLedger {
	credits: CloudCpCreditSummary;
	entries: CloudCpCreditEntry[];
	nextCursor?: string;
}

/** A plan the org can choose, priced from Stripe. Price fields are absent when Stripe could not be read. */
export interface CloudCpPlanOffer {
	name: string;
	id: string;
	unitAmount?: number;
	currency?: string;
	interval?: string;
	limits?: CloudCpPlanLimits;
	/**
	 * Days of free trial a Checkout of this plan starts. Set only while a Checkout the
	 * viewer starts now would begin one: one trial per org and per person, never for
	 * an org that already subscribed or trialed. Absent from older control planes.
	 */
	trialDays?: number;
	/** Usage credits the plan grants each paid month, yearly plans included; absent when none or credits are off. */
	includedCredits?: number;
	/** The same plan sold yearly, with the same limits; absent when the deployment sells it monthly only. */
	yearly?: CloudCpPlanOfferPrice;
}

/** How often a subscription renews. */
export type CloudCpBillingInterval = "month" | "year";

/** Another price a plan is sold at (its yearly price). Price fields are absent when Stripe could not be read. */
export interface CloudCpPlanOfferPrice {
	id: string;
	unitAmount?: number;
	currency?: string;
	interval?: string;
	/** Days of free trial a Checkout at this price starts; set as for CloudCpPlanOffer.trialDays. */
	trialDays?: number;
}

/** POST /orgs/{orgId}/billing/checkout and /billing/portal */
export interface CloudCpBillingLinkResponse {
	url: string;
}

// ---------------------------------------------------------------------------
// Shared sessions (`share_handlers.go`, `composer_handlers.go`, and the
// session.live frames of a live=1 event stream)
// ---------------------------------------------------------------------------

/** A person named by the composer lease. `name` is a display name, never an email. */
export interface CloudCpComposerParticipant {
	userId: string;
	name: string;
}

/**
 * The composer lease: a shared session's hard lock on talking to its agent.
 * Only the holder may send or steer.
 */
export interface CloudCpComposerLease {
	/** null while nobody holds the lease. */
	holder: CloudCpComposerParticipant | null;
	/** Increases with every grant; a holder presents it to send, steer, renew, or release. */
	epoch: number;
	/** Everyone waiting for the lease, first in line first. */
	waitlist: CloudCpComposerParticipant[];
	/** What the holder is typing, read-only for everyone else; null while they have typed nothing. */
	draft?: CloudCpComposerDraft | null;
}

/** The lease holder's draft; cursor is the caret's offset into text. */
export interface CloudCpComposerDraft {
	text: string;
	cursor: number;
}

/** Answer to every composer request; a refusal is this answer with `granted` false. */
export interface CloudCpComposerAnswer {
	composer: CloudCpComposerLease & {
		/** How long the caller's grant has left; 0 unless granted. */
		expiresInMs: number;
	};
	granted: boolean;
}

/** Someone with the session open right now. */
export interface CloudCpSessionViewer {
	userId: string;
	name: string;
	/** Profile photo from the sign-in provider, absent when unavailable. */
	avatarUrl?: string;
	/** member: an organization member; editor/viewer: a share grant's role. */
	role: "member" | "editor" | "viewer";
}

/** A session.live frame: the session's current live state, replacing the last one. */
export interface CloudCpSessionLive {
	type: "session.live";
	viewers: CloudCpSessionViewer[];
	composer: CloudCpComposerLease;
	/** Whether the person reading the stream may take the lease from its holder. */
	canTakeOver: boolean;
	/** The user the stream is authenticated as: the identity the server acts on. */
	you: string;
	/** What the session's turns run with, set by its owner. */
	chatSettings: CloudCpSessionChatSettings;
	/** Whether the person reading the stream owns the session and may change chatSettings. */
	canConfigure: boolean;
	/** Changes whenever a merge request in the project is asked for or decided. */
	mergeRequestsVersion?: string;
	/** Work the agent left running, and tasks that just failed; absent while there is none and from an older control plane. */
	backgroundTasks?: CloudCpBackgroundTask[];
	/** How people write together. Absent, the composer lease applies: a terminal session, or a control plane without shared composers. */
	collaboration?: CloudCpCollaboration;
}

/** Everyone who can write in the session sends whenever they like; messages wait their turn in the chat. */
export interface CloudCpCollaboration {
	/** Whose messages the person reading the stream may put into the running turn. */
	steer: "none" | "own" | "any";
	/** Everyone in `viewers`, in the same order. */
	people: CloudCpCollaborator[];
	/** The reader's own last request for write access, while they can only view. */
	writeRequest?: CloudCpWriteRequest;
	/** Pending requests, for whoever may decide them. */
	writeRequests?: CloudCpWriteRequest[];
}

export interface CloudCpCollaborator {
	userId: string;
	/** Stands for them in this session; a name of the app's identity palette. */
	color: string;
	canWrite: boolean;
	typing: boolean;
	draft?: "visible" | "hidden";
	selection?: CloudCpArtifactSelection;
}

/** Text selected in an artifact: which occurrence of quote (white space folded) in the artifact's text. */
export interface CloudCpArtifactSelection {
	path: string;
	quote: string;
	occurrence: number;
}

/** What someone is writing now. `revision` moves with every change. */
export interface CloudCpSessionDraft {
	userId: string;
	revision: number;
	text: string;
	cursor: number;
	hidden: boolean;
}

export interface CloudCpWriteRequest {
	id: string;
	sessionId: string;
	requestedBy: CloudCpPersonRef;
	status: "pending" | "approved" | "declined";
	createdAt: string;
	decidedAt?: string;
	canAskAgainAt?: string;
}

/** One background task of the session's agent, shaped as the local daemon reports one. */
export interface CloudCpBackgroundTask {
	id: string;
	runId?: string;
	kind: "shell" | "agent" | "other";
	description: string;
	state: "running" | "paused" | "completed" | "failed" | "stopped";
	startedAt?: string;
	endedAt?: string;
	/** Whether the person reading the stream may stop it now. */
	stoppable: boolean;
}

/** A session's owner-set turn settings; an absent field means the default. */
/** A person named by the control plane: their id and display name. */
export interface CloudCpPersonRef {
	userId: string;
	name: string;
}

/** A guest's request that a shared project's owner merge a pull request. */
export interface CloudCpMergeRequest {
	id: string;
	projectId: string;
	sessionId: string;
	sessionName: string;
	pullRequest: { id: string; number: number; url: string; title: string; repository: string };
	requestedBy: CloudCpPersonRef;
	status: "pending" | "merged" | "rejected";
	decidedBy?: CloudCpPersonRef;
	decidedAt?: string;
	createdAt: string;
}

/** One person in a shared session, as a board shows them. */
export interface CloudCpSessionParticipant {
	userId: string;
	name: string;
	/** Profile photo from the sign-in provider, absent when unavailable. */
	avatarUrl?: string;
	/** "owner" is the session's creator. */
	role: "owner" | "member" | "editor" | "viewer";
	/** Whether they have the session open now. */
	present: boolean;
	/** working while they hold the composer, waiting while in line for it. */
	state: "working" | "waiting" | "idle";
}

export interface CloudCpSharedSessionParticipants {
	sessionId: string;
	participants: CloudCpSessionParticipant[];
}

export interface CloudCpSessionChatSettings {
	model?: string;
	reasoningEffort?: string;
	/** Sent only when on: a control plane that predates it refuses the field. */
	fastMode?: boolean;
	mode?: "read-only" | "standard" | "trusted";
	approvalMode?: "default" | "accept-edits" | "auto" | "bypass-permissions";
}

export type CloudCpShareRole = "viewer" | "editor";

/** POST /orgs/{orgId}/projects/{projectId}/shares */
export interface CloudCpCreateShareLinkRequest {
	/** Shares one session; omitted, the whole project. */
	sessionId?: string;
	role?: CloudCpShareRole;
	/** anyone: whoever has the link; restricted: only `recipients`. */
	accessScope?: "anyone" | "restricted";
	recipients?: string[];
	interaction?: "view" | "interact";
	modeCap?: "read-only" | "standard" | "trusted";
	deniedCommands?: string[];
	expiresInHours?: number;
}

export interface CloudCpShareLink {
	id: string;
	orgId: string;
	projectId: string;
	sessionId?: string;
	role: CloudCpShareRole;
	status: "active" | "revoked";
	accessScope: "anyone" | "restricted";
	recipients: string[];
	interaction: "view" | "interact";
	modeCap?: string;
	deniedCommands: string[];
	expiresAt?: string;
	createdAt: string;
	updatedAt: string;
	/** Only in the creation response: the raw token is never stored. */
	token?: string;
	url?: string;
	/**
	 * Only in the creation response, and only when the control plane has short
	 * links turned on: the link's 22-character code (letters and digits).
	 */
	code?: string;
	/**
	 * Only in the creation response, with a code, and only when the control
	 * plane names a public origin for share links: https://<origin>/s/<code>.
	 */
	shortUrl?: string;
	/**
	 * How many people hold access because they opened this link. Absent on a
	 * control plane that predates it, which also can't remove them on revoke.
	 */
	joinedCount?: number;
}

/** A project or session someone shared with the caller. */
export interface CloudCpSharedProject {
	grant: {
		id: string;
		role: CloudCpShareRole;
		status: string;
		modeCap?: string;
		deniedCommands: string[];
		redeemedAt: string;
	};
	project: CloudCpProject;
	/** The person already belongs to the project's organization: no grant was made. */
	member?: boolean;
	sessionId?: string;
	sessionName?: string;
	sharedByName?: string;
	/** The team this reaches the caller through, when not shared with them directly. */
	viaTeamId?: string;
	viaTeamName?: string;
	/** How the caller got it: from a link, shared directly, or through a team. */
	source?: "link" | "direct" | "team";
}

/** A named group of people in a workspace that sessions and projects are shared with. */
export interface CloudCpTeam {
	id: string;
	orgId: string;
	/** The workspace's name, for teams the caller is in elsewhere. */
	orgName?: string;
	name: string;
	/** Everyone in the team, invited emails included. */
	memberCount: number;
	/** The caller's role in the team; absent when they aren't in it. */
	yourRole?: "owner" | "member";
	/** Owners and workspace admins can change the team. */
	canManage: boolean;
	sharedSessions: number;
	sharedProjects: number;
	createdAt: string;
	updatedAt: string;
}

export interface CloudCpTeamMember {
	id: string;
	teamId: string;
	/** Set once the workspace knows who this is. */
	userId?: string;
	/** Absent for people outside the caller's workspace. */
	email?: string;
	/** Absent until the person is known to the workspace. */
	name?: string;
	role: "owner" | "member";
	/** Added by email and hasn't opened AO since. */
	invited: boolean;
	you: boolean;
	/** Already in the team's workspace, so shares can't change what they can do. */
	workspaceMember: boolean;
	addedAt: string;
}

export interface CloudCpShareSubject {
	kind: "user" | "email" | "team";
	userId?: string;
	email?: string;
	name?: string;
	teamId?: string;
	teamName?: string;
	memberCount?: number;
	workspaceMember?: boolean;
}

/** One grant as the share dialog lists it. */
export interface CloudCpShareEntry {
	grantId: string;
	subject: CloudCpShareSubject;
	scope: "session" | "project";
	sessionId?: string;
	sessionName?: string;
	projectId: string;
	projectName: string;
	role: CloudCpShareRole;
	modeCap?: "read-only" | "standard" | "trusted";
	deniedCommands: string[];
	source: "link" | "direct" | "team";
	sharedByName?: string;
	createdAt: string;
}

export interface CloudCpTeamDetail {
	team: CloudCpTeam;
	members: CloudCpTeamMember[];
	shares: CloudCpShareEntry[];
	/** Shares members left, newest first; only for team managers and absent from older control planes. */
	departures?: CloudCpTeamDeparture[];
}

/** A project, or one session, shared with a team that one person in it left. */
export interface CloudCpTeamDeparture {
	/** The person's team row (CloudCpTeamMember.id). */
	memberId: string;
	userId: string;
	grantId: string;
	scope: "project" | "session";
	projectId: string;
	projectName: string;
	sessionId?: string;
	sessionName?: string;
	leftAt: string;
}

/** What removing someone, leaving, or deleting a team takes away. */
export interface CloudCpTeamImpact {
	people: number;
	sessions: number;
	projects: number;
	/** What a removed person still reaches another way. */
	keeps: string[];
}

export interface CloudCpShareAccess {
	/** The session's creator; absent for a whole project. */
	owner?: CloudCpShareSubject;
	entries: CloudCpShareEntry[];
}

export interface CloudCpEffectiveAccess {
	role?: "member" | "editor" | "viewer";
	modeCap?: "read-only" | "standard" | "trusted";
	source?: "workspace" | "team" | "direct" | "link" | "project";
	teamId?: string;
	teamName?: string;
}

export interface CloudCpTeamMemberAccess {
	member: CloudCpTeamMember;
	access: CloudCpEffectiveAccess;
}

export interface CloudCpShareCandidate {
	kind: "team" | "user";
	teamId?: string;
	name: string;
	email?: string;
	memberCount?: number;
	/** The first few people in a team, to tell similar teams apart. */
	memberNames?: string[];
	/** A person already in the workspace, who has full access without a share. */
	workspaceMember?: boolean;
}

export interface CloudCpTeamMemberInput {
	email: string;
	role?: "owner" | "member";
}

export interface CloudCpCreateShareGrantsRequest {
	sessionId?: string;
	subjects: Array<{ teamId: string } | { email: string }>;
	role: CloudCpShareRole;
	modeCap?: "read-only" | "standard" | "trusted";
	deniedCommands?: string[];
}

// Typed contracts for the cloud control plane's renderer-facing v0 surface
// (`/api/cloud/v1/*`, WorkOS Bearer auth). Every shape below is derived from
// the Go handler request/response structs in `cloud/internal/httpapi` — do not
// add fields the control plane does not serve. Go `time.Time` fields arrive as
// RFC 3339 strings and are typed as `string` here.

/** Error envelope the control plane writes for every non-2xx response (`transport.go` errorEnvelope). */
export type CloudCpErrorEnvelope = Schemas["ErrorEnvelope"];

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
export type CloudCpSandboxProviders = Schemas["SandboxProviders"];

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
export type CloudCpOffering = Schemas["Offering"];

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

/** One active member of an organization (GET /orgs/{orgId}/members). */
export interface CloudCpOrgMember {
	userId: string;
	email: string;
	displayName: string;
	/** Profile photo from the sign-in provider, absent when unavailable. */
	avatarUrl?: string;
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

export type CloudCpPageInfo = Schemas["PageInfo"];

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
	| { kind: "team"; teamId: string }
	| { kind: "orchestrator"; projectId: string };

/** A mention as a message's or steer's event records it, with the name it had then. */
export type CloudCpEventMention = Schemas["EventMention"];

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
export type CloudCpMentionCandidates = Schemas["MentionCandidates"];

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
export type CloudCpAsidePerson = Schemas["AsidePerson"];

/**
 * GET /orgs/{orgId}/sessions/{sessionId}/asides: one aside (a comment thread,
 * as the person sees it) as the caller sees it.
 */
export type CloudCpAside = Schemas["Aside"];

/** One state change of a comment thread: "{Name} resolved this", "reopened this", "sent this thread to the agent". */
export type CloudCpAsideHistoryEntry = Schemas["AsideHistoryEntry"];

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
export type CloudCpAsideCreateRequest = Schemas["AsideCreateInput"];

/** The message a reply with sendToAgent sent the agent. */
export type CloudCpAsideSentMessage = Schemas["AsideSentMessage"];

/** A thread as "Also send to agent" sent it, on the user message the agent got. */
export type CloudCpFromAside = Schemas["FromAside"];

export interface CloudCpAsideListResponse {
	items: CloudCpAside[];
}

export type CloudCpAsideReply = Schemas["AsideReply"];

/** GET /orgs/{orgId}/sessions/{sessionId}/asides/{asideId}: the message and a page of replies, oldest first. */
export type CloudCpAsideThread = Schemas["AsideThread"];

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
import type { AddAgentAccountInput, BillingNudgeSignals, RenameAgentAccountInput, CloudAgentAccount, CloudAgentAccountLimits, CloudAgentAccountLimitWindow, CloudTokenUsageHour, OfferingCloudSuggestions, OfferingNudges, SessionAgentAccount } from "../../../../../packages/cloud-client/src/types";
import type { SessionForkOptions } from "../../../../../packages/cloud-client/src/types";
import type { components } from "../../../../../packages/cloud-client/src/schema";
import type { CreateCustomModelConnectionInput, CustomModelConnection, CustomModelConnectionList, CustomModelProtocol, UpdateCustomModelConnectionInput } from "../../../../../packages/cloud-client/src/types";
import type { ComputeConnection, ComputeProvider, ComputeProviderField, CreateComputeConnectionInput, SessionCompute, UpdateComputeConnectionInput } from "../../../../../packages/cloud-client/src/types";

type Schemas = components["schemas"];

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
import type { Project as CloudProjectSchema, OrchestratorMode as CloudOrchestratorModeSchema, ProjectRoutineList, ProjectFollowUpList, NeedsYouList, OrchestratorIdentityView as CloudOrchestratorIdentitySchema, SetOrchestratorIdentityInput, CreateOrchestratorInput, ProjectRepositoryEntry, ProjectRepositoryChange, EnsureChatOrchestratorInput, EnsureChatOrchestratorResult, ProjectConfig, ProjectAgentConfig, ProjectSettingsInput, ProjectEnvironment, ProjectIntakeStatus, ProjectTrackerIntake, BrowserSignins, Automation, AutomationRun, AutomationList, AutomationRunList, CreateAutomationInput, UpdateAutomationInput, ServiceKey, ServiceKeyLevel, ServiceKeyList, ServiceKeyComputer, SetServiceKeyComputersInput, CreateServiceKeyInput, CreatedServiceKey, Secret, SecretList, SecretMode, SecretInjection, CreateSecretInput, UpdateSecretInput, RepositoryRequest, SessionCommandRun, SessionCommandRunList, RunSessionCommandInput, SlackConnection, SlackConnectionResponse, SlackAuthorization, ConnectSlackInput, SlackBot, SlackBotResponse, UpdateSlackBotInput, SlackBotList, SlackBotPlace, SlackChannel, SlackChannelList } from "../../../../../packages/cloud-client/src/types";
export type { ProjectRoutineList as CloudCpProjectRoutineList, ProjectFollowUpList as CloudCpProjectFollowUpList, NeedsYouList as CloudCpNeedsYouList };

export type CloudCpProjectAgentConfig = ProjectAgentConfig;
/** A project's environment variables; `value` only for an owner or admin (`editable`). */
export type CloudCpProjectEnvironment = ProjectEnvironment;
export type CloudCpSecret = Secret;
export type CloudCpSecretList = SecretList;
export type CloudCpSecretMode = SecretMode;
export type CloudCpSecretInjection = SecretInjection;
export type CloudCpCreateSecretRequest = CreateSecretInput;
export type CloudCpUpdateSecretRequest = UpdateSecretInput;
export type CloudCpCommandRun = SessionCommandRun;
export type CloudCpCommandRunList = SessionCommandRunList;
export type CloudCpRunCommandRequest = RunSessionCommandInput;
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
/** The signed-in person's Slack workspace connection, and the bot they gave an orchestrator there. */
export type CloudCpSlackConnection = SlackConnection;
export type CloudCpSlackConnectionResponse = SlackConnectionResponse;
export type CloudCpSlackAuthorization = SlackAuthorization;
export type CloudCpConnectSlackRequest = ConnectSlackInput;
export type CloudCpSlackBot = SlackBot;
export type CloudCpSlackBotList = SlackBotList;
export type CloudCpSlackBotPlace = SlackBotPlace;
export type CloudCpSlackBotResponse = SlackBotResponse;
export type CloudCpSlackChannel = SlackChannel;
export type CloudCpSlackChannelList = SlackChannelList;
export type CloudCpUpdateSlackBotRequest = UpdateSlackBotInput;
/** A model endpoint the user saved for Cloud (custom-model-endpoints). */
export type CloudCpCustomModelConnection = CustomModelConnection;
export type CloudCpCustomModelConnectionList = CustomModelConnectionList;
export type CloudCpCustomModelProtocol = CustomModelProtocol;
export type CloudCpCreateCustomModelConnectionRequest = CreateCustomModelConnectionInput;
export type CloudCpUpdateCustomModelConnectionRequest = UpdateCustomModelConnectionInput;
export interface CloudCpCustomModelConnectionResponse {
	connection: CloudCpCustomModelConnection;
}
/**
 * Where a Coder project's orchestrator runs (config.orchestratorSandboxProvider):
 * "freestyle", the default and the same as absent (the Cloud VM: boat), or "coder".
 */
export type CloudCpOrchestratorSandboxProvider = NonNullable<ProjectConfig["orchestratorSandboxProvider"]>;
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
export type CloudCpProjectRepo = Schemas["ProjectRepository"];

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

/** PATCH /orgs/{orgId}/projects/{projectId}/identity: omitted and null fields are kept. */
export type CloudCpSetOrchestratorIdentityRequest = SetOrchestratorIdentityInput;
/** POST /orgs/{orgId}/orchestrators (requires an Idempotency-Key header). */
export type CloudCpCreateOrchestratorRequest = Omit<CreateOrchestratorInput, "config"> & { config?: Record<string, unknown> };
/** One repository of a project, its main one first (GET .../repos). */
export type CloudCpProjectRepository = ProjectRepositoryEntry;
/** A repository change's answer: the project and its repositories after it. */
export type CloudCpProjectRepositoryChange = Omit<ProjectRepositoryChange, "project"> & { project: CloudCpProject };
export type CloudCpRepositoryRequest = RepositoryRequest;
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

export interface CloudCpProjectResponse {
	project: CloudCpProject;
}

export interface CloudCpProjectListResponse {
	items: CloudCpProject[];
	page: CloudCpPageInfo;
}

/** DELETE /orgs/{orgId}/projects/{projectId} responds 202: archive is asynchronous. */
export type CloudCpProjectDeletedResponse = Schemas["DeleteProjectResponse"];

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
	/** Sidebar folder to file a worker in: its id, or a name (made when new). Sent only when the session list carries folders. */
	folder?: string;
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

export type CloudCpSessionMoveCancelled = Schemas["SessionMoveCancelled"];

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
	/** The orchestrator session this one reports to, always in the same project. Absent without one, and from older control planes. */
	parentSessionId?: string;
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
	/** How far the caller read its chat on any of their devices. Absent when never read, and from older control planes. */
	readAt?: string;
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
export type CloudCpSessionAgentUsageLimit = Schemas["SessionAgentUsageLimit"];

/** PUT .../agent-usage-limit/auto-resume and POST .../agent-usage-limit/resume */
export type CloudCpSessionAgentUsageLimitResponse = Schemas["SessionAgentUsageLimitResponse"];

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

export type CloudCpSubagent = Schemas["Subagent"];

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
export type CloudCpSessionPinResponse = Schemas["SessionPinResponse"];

/** POST /orgs/{orgId}/sessions/{sessionId}/read */
export interface CloudCpSessionReadResponse {
	sessionId: string;
	readAt: string;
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

/** GET /orgs/{orgId}/chat-search */
export type CloudCpChatSearchResponse = Schemas["ChatSearchResults"];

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
export type CloudCpSessionStartupError = Schemas["SessionStartupError"];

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

export type CloudCpSavedTerminal = Schemas["SavedTerminal"];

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

export type CloudCpUpdateSessionPreferencesRequest = Schemas["UpdateSessionPreferencesInput"];

/** A folder grouping a project's worker sessions in the sidebar, the same for everyone in the project. */
export type CloudCpSessionFolder = Schemas["SessionFolder"];

export interface CloudCpSessionListResponse {
	items: CloudCpSession[];
	/** Absent after the first page, and from a control plane without folders. */
	folders?: CloudCpSessionFolder[];
	page: CloudCpPageInfo;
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

export type CloudCpPullRequestOpener = Schemas["PullRequestOpener"];

/**
 * Whether the person AO merges a pull request as may merge it, and where:
 * permission is their GitHub permission on its repository (write covers
 * maintain and admin; read covers triage), via is ao (AO merges it as them),
 * github (only on GitHub: AO can't write there as them, for example its
 * GitHub App isn't installed) or none (a maintainer has to merge it).
 */
export type CloudCpPullRequestMergeAccess = Schemas["PullRequestMergeAccess"];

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
export type CloudCpLinkedPullRequest = Schemas["LinkedPullRequest"];

export type CloudCpAOReviewState = "needs_review" | "running" | "up_to_date" | "changes_requested" | "ineligible";

export type CloudCpAOReviewRun = Schemas["AOReviewRun"];

export type CloudCpTriggerReviewsRequest = Schemas["TriggerSessionReviewsRequest"];

/** The reviewer conversation a Cloud session shows: its newest review that runs in Chat. */
export type CloudCpReviewerSurface = Schemas["ReviewerSurface"];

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
	/** Whether a review can be given one pull request and a focus; an older control plane ignores both. */
	scopedReviews?: boolean;
}

export type CloudCpHarnessStatus = Schemas["HarnessStatus"];

export type CloudCpHarnessInspectResponse = Schemas["HarnessInspectResponse"];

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
export type CloudCpHarnessVersion = Schemas["CloudHarnessVersion"];

/** GET /orgs/{orgId}/harness-versions. */
export type CloudCpHarnessVersionsResponse = Schemas["CloudHarnessVersions"];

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
}

/** PUT /me/default-interface: the user's current default worker session interface. */
export type CloudCpPutDefaultInterfaceRequest = Schemas["PutDefaultInterfaceInput"];

/** PUT /me/data-retention. */
export type CloudCpPutDataRetentionRequest = Schemas["PutDataRetentionInput"];

/** The retention as stored (unchanged by a dry run) and what the requested period deletes. */
export interface CloudCpDataRetentionChange extends CloudCpDataRetention {
	/** The user's sessions older than the requested period whose content is not deleted yet. */
	sessionsToDelete: number;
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
export type CloudCpMoveExportResponse = Schemas["SessionMoveExport"];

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
	/** The command run whose output `text` quotes (offering session.commandRuns). */
	quotedCommandRunId?: string;
}

/** POST /orgs/{orgId}/sessions/{sessionId}/turns/{turnId}/steer. */
export type CloudCpSteerTurnRequest = Schemas["SteerTurnInput"];

export type CloudCpChatSkillsResponse = Schemas["ChatSkillsResponse"];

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

export type CloudCpClientEvent = import("../../../../../packages/shared/cloud/conversation-types").CloudClientEvent;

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
export type CloudCpEditQueuedMessageRequest = Schemas["EditQueuedMessageInput"];

/** The chat.user_message_edited event the edit appended. */
export interface CloudCpEditQueuedMessageResponse {
	event: CloudCpClientEvent;
}

export type CloudCpChatBranches = Schemas["ChatBranches"];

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
export type CloudCpChatEventsResponse = import("../../../../../packages/shared/cloud/chat-history").CloudChatEventsPage;

/** POST /orgs/{orgId}/sessions/{sessionId}/chat/prompt-suggestion */
export type CloudCpPromptSuggestionRequest = Schemas["PromptSuggestionInput"];

export type CloudCpPromptSuggestionResponse = Schemas["PromptSuggestion"];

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
export type CloudCpAgentProvider = "claude-code" | "codex" | "cursor" | "opencode" | "agy" | "grok";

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
export type CloudCpSwitchSessionAgentAccountRequest = Schemas["SwitchSessionAgentAccountInput"];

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
export type CloudCpStartGitHubInstallationResponse = Schemas["GitHubInstallationStart"];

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
export type CloudCpCreateGitHubRepositoryRequest = Schemas["CreateGitHubRepositoryInput"];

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
export type CloudCpBillingUsage = Schemas["BillingUsage"];

/** One local day of an org's session hours. */
export type CloudCpDailySessionHours = Schemas["DailySessionHours"];

/** GET /orgs/{orgId}/billing/usage/daily */
export type CloudCpDailyBillingUsage = Schemas["DailyBillingUsage"];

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
	/** Collaborator seats; absent from a control plane without them. */
	seats?: CloudCpSeatSummary;
}

/**
 * Collaborator seats: what lets a guest (someone a session or project was
 * shared with who is not in the workspace) use an editor share without a plan
 * of their own. The workspace pays; a seat carries no credits.
 */
export interface CloudCpSeatSummary {
	/** Seats apply to this workspace's guests (false for contract, internal and grandfathered workspaces). */
	enabled: boolean;
	/** Price of one seat, in minor units of currency; absent when Stripe could not be read. */
	unitAmount?: number;
	currency?: string;
	interval?: "month" | "year";
	/** Seats paid for this billing period: how many can be given now. */
	purchased: number;
	/** Seats the next renewal bills, when fewer than purchased: a lower count takes effect then. */
	renewing?: number;
	/** Seats given out, including ones waiting for their first payment. */
	assigned: number;
	subscriptionStatus?: string;
	renewsAt?: string;
	/** When the seat subscription ends; absent while it renews. */
	cancelAt?: string;
	/** The reader may buy and give seats: an owner or admin on an active plan, while seats are sold. */
	canBuy: boolean;
	/** Guests start needing a seat at this time; absent once they do. */
	enforcedFrom?: string;
}

export type CloudCpSeatStatus = "requested" | "pending_payment" | "active";

/** One seat, or one guest's request for a seat. */
export interface CloudCpSeatAssignment {
	id: string;
	userId?: string;
	email?: string;
	name?: string;
	status: CloudCpSeatStatus;
	/** The holder has a plan of their own, so the seat does nothing for them now. */
	redundant: boolean;
	/** The holder still has an editor share in the workspace. */
	hasAccess?: boolean;
	createdAt: string;
}

/** GET /orgs/{orgId}/billing/seats */
export interface CloudCpSeatList {
	seats: CloudCpSeatSummary;
	items: CloudCpSeatAssignment[];
}

/** Who a seat is for: an AO account, or an email without one yet. */
export type CloudCpSeatTarget = { userId: string } | { email: string };
/** A seat to give; confirmPurchase once the caller agreed to the price of buying one. */
export type CloudCpSeatAssignInput = CloudCpSeatTarget & { confirmPurchase?: boolean };

/** POST /orgs/{orgId}/billing/seats: the seat, and for the first one a Stripe Checkout to pay for it. */
export interface CloudCpSeatAssignResult {
	seat: CloudCpSeatAssignment;
	checkoutUrl?: string;
}

/** Whether the caller can use a shared project's editor share. */
export interface CloudCpSharedProjectSeat {
	/** They need a seat from the workspace, or a plan of their own. */
	required: boolean;
	coveredBy: "own_plan" | "seat" | "not_needed" | "none";
	/** They already asked the workspace for a seat. */
	requested?: boolean;
}

/** The account's usage credits (one credit is one session-hour; amounts in credit-minutes). */
export type CloudCpCreditSummary = Schemas["CreditSummary"];

/** A top-up: whole credits from minCredits to maxCredits, each at unitAmount (minor units of currency). */
export type CloudCpCreditTopUpOffer = Schemas["CreditTopUpOffer"];

/** GET /public/free-cloud: the deployment's free first hour, read without signing in. */
export type CloudCpPublicFreeCloud = Schemas["PublicFreeCloud"];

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
export type CloudCpComposerParticipant = Schemas["ComposerParticipant"];

/**
 * The composer lease: a shared session's hard lock on talking to its agent.
 * Only the holder may send or steer.
 */
export type CloudCpComposerLease = Schemas["ComposerLeaseState"];

/** Answer to every composer request; a refusal is this answer with `granted` false. */
export type CloudCpComposerAnswer = Schemas["ComposerLeaseAnswer"];

/** Someone with the session open right now. */
export type CloudCpSessionViewer = Schemas["SessionViewer"];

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
	/** This person's editor share reads as a viewer's until they have a seat or a plan of their own. */
	youSeatRequired?: boolean;
	repositoryRequestsVersion?: string;
	/** Work the agent left running, and tasks that just failed; absent while there is none and from an older control plane. */
	backgroundTasks?: CloudCpBackgroundTask[];
	/** How people write together. Absent, the composer lease applies: a terminal session, or a control plane without shared composers. */
	collaboration?: CloudCpCollaboration;
}

/** Everyone who can write in the session sends whenever they like; messages wait their turn in the chat. */
export type CloudCpCollaboration = Schemas["SessionCollaboration"];

/** Text selected in an artifact: which occurrence of quote (white space folded) in the artifact's text. */
export interface CloudCpArtifactSelection {
	path: string;
	quote: string;
	occurrence: number;
}

/** What someone is writing now. `revision` moves with every change. */
export type CloudCpSessionDraft = Schemas["SessionDraft"];

export type CloudCpWriteRequest = Schemas["WriteRequest"];

/** One background task of the session's agent, shaped as the local daemon reports one. */
export type CloudCpBackgroundTask = Schemas["SessionBackgroundTask"];

/** A session's owner-set turn settings; an absent field means the default. */
/** A person named by the control plane: their id and display name. */
export interface CloudCpPersonRef {
	userId: string;
	name: string;
}

/** A guest's request that a shared project's owner merge a pull request. */
export type CloudCpMergeRequest = Schemas["MergeRequest"];

/** One person in a shared session, as a board shows them. */
export type CloudCpSessionParticipant = Schemas["SessionParticipant"];

export type CloudCpSharedSessionParticipants = Schemas["SharedSessionParticipants"];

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
export type CloudCpCreateShareLinkRequest = Schemas["CreateShareLinkInput"];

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
	/** Profile photo from the sign-in provider, absent when unavailable. */
	sharedByAvatarUrl?: string;
	/** The team this reaches the caller through, when not shared with them directly. */
	viaTeamId?: string;
	viaTeamName?: string;
	/** How the caller got it: from a link, shared directly, or through a team. */
	source?: "link" | "direct" | "team";
	/** Whether the caller can use an editor share; absent from a control plane without seats. */
	seat?: CloudCpSharedProjectSeat;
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
	/** Profile photo from the sign-in provider, absent when unavailable. */
	avatarUrl?: string;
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
	/** Profile photo from the sign-in provider, only for a user; absent when unavailable. */
	avatarUrl?: string;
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
	/** Profile photo from the sign-in provider, only for a user; absent when unavailable. */
	avatarUrl?: string;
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

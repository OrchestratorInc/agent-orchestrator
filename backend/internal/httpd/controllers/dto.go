package controllers

import (
	"encoding/json"
	"sort"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/devimport"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/legacyimport"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	agentsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/agent"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentaccounts"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentauth"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/computeruse"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/dictation"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/secrets"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionimport"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/systemcheck"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/systeminstall"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"

	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

// ConversationFindParam identifies the chat whose retained text is searched.
type ConversationFindParam struct {
	ConversationID string `path:"conversationId" required:"true"`
}

// ConversationFindQuery defines a literal query, reading anchor and cursor.
type ConversationFindQuery struct {
	Query              string `query:"query" description:"Case-insensitive literal substring in displayed message text (maximum 512 characters)."`
	Cursor             string `query:"cursor,omitempty" description:"Opaque continuation bound to query and transcript revision."`
	AnchorMessageID    string `query:"anchorMessageId,omitempty" description:"Start at or after this visible message when cursor is absent."`
	AnchorBlock        int    `query:"anchorBlock,omitempty" minimum:"0"`
	AnchorOffset       int    `query:"anchorOffset,omitempty" minimum:"0"`
	AnchorSequence     int64  `query:"anchorSequence,omitempty" minimum:"0" description:"Fallback position when the anchor message was removed."`
	FallbackToPrevious bool   `query:"fallbackToPrevious,omitempty" description:"Choose the preceding match if a removed anchor has no following match."`
}

// ConversationFindWindowQuery locates bounded context around one match.
type ConversationFindWindowQuery struct {
	Sequence int64 `query:"sequence" required:"true" minimum:"1"`
}

// ConversationFindResponse returns occurrence positions and complete counts.
type ConversationFindResponse chatsvc.FindResult

// CreateReportRequest is the local caller-to-daemon report submission contract.
// SessionID attributes the report; like the rest of AO's unauthenticated
// loopback API, it is not cryptographic proof of worker authorship. Reports do
// not mutate or derive authoritative session status.
type CreateReportRequest struct {
	SessionID  string                `json:"sessionId"`
	State      string                `json:"state,omitempty" enum:"checkpoint,needs_input,stuck,done,waiting,blocked"`
	Note       string                `json:"note,omitempty" maxLength:"4000" description:"At most 1000 characters, or 4000 for a routine worker's done report."`
	Message    string                `json:"message,omitempty" maxLength:"1000"`
	Outputs    []ReportOutputRequest `json:"outputs,omitempty"`
	FollowUpID string                `json:"followUpId,omitempty" description:"Id of an open follow-up about this worker; the report closes it, or confirms a watch's condition."`
	WaitingFor string                `json:"waitingFor,omitempty" description:"With state waiting in Orchestrator V2: how long the wait is expected to last, as a Go duration from 1m to 24h. Orchestrator flags the worker when it is still quiet after that."`
}

// ReportOutputRequest is one ordered structured output reference.
type ReportOutputRequest struct {
	Kind      string `json:"kind" enum:"artifact,pr_created,pr_reviewed"`
	Reference string `json:"reference" minLength:"1"`
	Label     string `json:"label,omitempty"`
}

// CreateReportResponse returns only the durable identifier needed to correlate
// a successful submission without echoing report contents.
type CreateReportResponse struct {
	ID string `json:"id"`
}

// ReportOutputResponse is one ordered output reference in the read projection.
type ReportOutputResponse struct {
	Kind      string `json:"kind"`
	Reference string `json:"reference"`
	Label     string `json:"label,omitempty"`
}

// ReportResponse is one persisted worker claim, independent of delivery state.
type ReportResponse struct {
	ID              string                 `json:"id"`
	SessionID       string                 `json:"sessionId"`
	ProjectID       string                 `json:"projectId"`
	State           string                 `json:"state,omitempty"`
	Note            string                 `json:"note,omitempty"`
	Message         string                 `json:"message,omitempty"`
	Outputs         []ReportOutputResponse `json:"outputs,omitempty"`
	CreatedAt       time.Time              `json:"createdAt"`
	RepeatCount     int64                  `json:"repeatCount"`
	DeliveryState   string                 `json:"deliveryState,omitempty" enum:"pending,claimed,acknowledged,failed,abandoned"`
	DeliveredTurnID string                 `json:"deliveredTurnId,omitempty" description:"The orchestrator chat turn the report was delivered into. Empty while undelivered, for a terminal orchestrator, and for reports delivered before the daemon recorded it."`
}

// ListReportsResponse contains a project's ordered persisted reports.
type ListReportsResponse struct {
	Reports              []ReportResponse `json:"reports"`
	RecordsDeliveredTurn bool             `json:"recordsDeliveredTurn" description:"True when this daemon records deliveredTurnId on the reports it delivers."`
}

// ListReportsQuery selects reports by stable project identity.
type ListReportsQuery struct {
	ProjectID string   `query:"projectId" required:"true" description:"Stable project identifier."`
	SessionID []string `query:"sessionId,omitempty" description:"Only reports filed by these sessions. Repeat the parameter for several sessions."`
}

// CreateFollowUpRequest sets a timer (delaySeconds) or an event watch (workerId and state).
type CreateFollowUpRequest struct {
	DelaySeconds   int64  `json:"delaySeconds,omitempty" minimum:"1" description:"Fire this many seconds from now (timer)."`
	WorkerID       string `json:"workerId,omitempty" description:"Worker session the follow-up is about; required for a watch."`
	State          string `json:"state,omitempty" enum:"checkpoint,blocked,needs_input,stuck,done,any,silent,user_replied,question_answered,user_returned,addressed,review_requested,new_commits,ci_finished,closed,needs_user" description:"Report state to watch for (silent fires when the worker stops mid-task without reporting); on a timer with workerId, the state that closes it early; with user, the user event to watch for; with pr, the PR event to watch for."`
	Instruction    string `json:"instruction" maxLength:"1000" description:"What to do when it fires; for a checkpoint or any watch, the condition the worker is asked to confirm."`
	TimeoutSeconds int64  `json:"timeoutSeconds,omitempty" minimum:"1" description:"Watch only: wake the orchestrator if it has not fired this many seconds from now. Checkpoint and any watches default to 2 hours."`
	User           bool   `json:"user,omitempty" description:"A follow-up with the user rather than a worker."`
	Unless         string `json:"unless,omitempty" enum:"user_replied,question_answered,user_returned" description:"With user and a delay: fire only if this user event has not happened by then (a nudge)."`
	MaxAttempts    int    `json:"maxAttempts,omitempty" minimum:"1" maximum:"10" description:"With unless: how many nudges before the item moves to the digest. Default 1."`
	RelatedRef     string `json:"relatedRef,omitempty" maxLength:"200" description:"The notification, question or digest item a user follow-up is about."`
	PR             string `json:"pr,omitempty" maxLength:"300" description:"Watch this GitHub pull request, as owner/repo#12 or its link, instead of a worker."`
	RequestedBy    string `json:"requestedBy,omitempty" enum:"user,orchestrator" description:"Whose idea it is: user when the user asked for this reminder or watch, orchestrator for the orchestrator's own check, which the user is not shown. Shown when omitted."`
}

// SendSlackMessageRequest is a message the user asked their orchestrator to send in Slack.
type SendSlackMessageRequest struct {
	To   string `json:"to" minLength:"1" description:"A channel the orchestrator's Slack bot is in, by name or ID, or me for the user's own direct messages."`
	Text string `json:"text" minLength:"1" description:"The message."`
}

// SendSlackMessageResponse says where the message went.
type SendSlackMessageResponse struct {
	To string `json:"to" description:"The channel as #name, or me for the user's own direct messages."`
}

// FollowUpResponse is one orchestrator follow-up.
type FollowUpResponse struct {
	ID              string     `json:"id"`
	Kind            string     `json:"kind" enum:"timer,event_watch,worker_reminder"`
	Status          string     `json:"status" enum:"open,fired,canceled,timed_out,satisfied"`
	TargetKind      string     `json:"targetKind" enum:"worker,user,pr"`
	TargetSessionID string     `json:"targetSessionId,omitempty"`
	Event           string     `json:"event,omitempty" enum:"user_replied,question_answered,user_returned,addressed,review_requested,new_commits,ci_finished,closed,needs_user"`
	FireMode        string     `json:"fireMode" enum:"on_event,at_time,unless_event_by"`
	RelatedRef      string     `json:"relatedRef,omitempty" description:"What a user follow-up is about, or the watched PR as owner/repo#12."`
	Outcome         string     `json:"outcome,omitempty" description:"What happened on the PR when its watch fired."`
	Attempts        int        `json:"attempts"`
	MaxAttempts     int        `json:"maxAttempts"`
	DueAt           *time.Time `json:"dueAt,omitempty"`
	State           string     `json:"state,omitempty"`
	Instruction     string     `json:"instruction"`
	CreatedAt       time.Time  `json:"createdAt"`
	ClosedAt        *time.Time `json:"closedAt,omitempty"`
	FiredReportID   string     `json:"firedReportId,omitempty"`
	CreatedTurnID   string     `json:"createdTurnId,omitempty" description:"The orchestrator chat turn whose reply set it up. Empty when it was set outside a turn or before the daemon recorded it."`
	FiredTurnID     string     `json:"firedTurnId,omitempty" description:"The orchestrator chat turn its last firing was delivered into, so that reply can say what woke it."`
	RequestedBy     string     `json:"requestedBy,omitempty" enum:"user,orchestrator" description:"Whose idea it was. Empty when it was not recorded."`
}

// ListFollowUpsResponse is a project's follow-ups, oldest first.
type ListFollowUpsResponse struct {
	FollowUps []FollowUpResponse `json:"followUps"`
}

// NeedsYouItemResponse is one thing the user has to do for one of an orchestrator's workers.
type NeedsYouItemResponse struct {
	ID          string     `json:"id"`
	Kind        string     `json:"kind" enum:"permission,question,review,merge,failed,stuck"`
	Title       string     `json:"title,omitempty" description:"One short line: a question's header or first sentence, a PR's title or what went wrong. Empty when nothing says more than the kind."`
	More        int        `json:"more,omitempty" description:"How many further questions the question card has."`
	Text        string     `json:"text,omitempty" description:"The whole text the title is taken from, without a question's choices."`
	SessionID   string     `json:"sessionId"`
	SessionName string     `json:"sessionName"`
	ActivityID  string     `json:"activityId,omitempty" description:"The chat item that shows a question or permission request."`
	PRURL       string     `json:"prUrl,omitempty"`
	Since       *time.Time `json:"since,omitempty" description:"When it began to wait for the user. Missing when that is not known."`
}

// ListNeedsYouResponse is what waits for the user in an orchestrator's project: permission requests first, then the longest wait first.
type ListNeedsYouResponse struct {
	Items []NeedsYouItemResponse `json:"items"`
}

// ListFollowUpsQuery chooses whether closed follow-ups are listed.
type ListFollowUpsQuery struct {
	All bool `query:"all,omitempty" description:"Include fired and canceled follow-ups."`
}

// FollowUpIDParam is the {followUpId} path parameter.
type FollowUpIDParam struct {
	FollowUpID string `path:"followUpId" description:"Follow-up identifier."`
}

// ListPRSubscriptionsQuery is the query for GET /sessions/{sessionId}/pr/subscriptions.
type ListPRSubscriptionsQuery struct {
	All bool `query:"all,omitempty" description:"Include fired and canceled subscriptions."`
}

// PRSubscriptionIDParam is the {subscriptionId} path parameter.
type PRSubscriptionIDParam struct {
	SubscriptionID string `path:"subscriptionId" description:"PR subscription identifier."`
}

// HTTP response envelopes for the projects surface — the SINGLE definition of
// each wire shape. The handlers encode these (envelope.WriteJSON), and
// apispec.Build reflects these same types into openapi.yaml, so the served
// contract and the generated spec can't disagree. The request side needs no
// wrappers: handlers decode the body straight into the project commands
// (projectsvc.AddInput), which apispec also reflects.

// ProjectIDParam is the {id} path parameter shared by the /projects/{id}
// routes. Handlers read it via chi.URLParam (see projectID); it is declared here
// so every wire input/output shape has one home, and apispec.Build reflects it
// as the path parameter.
type ProjectIDParam struct {
	ID string `path:"id" description:"Project identifier (registry key)."`
}

// ProjectRepoParam addresses one repo of a project.
type ProjectRepoParam struct {
	ID   string `path:"id" description:"Project identifier (registry key)."`
	Name string `path:"name" description:"Repo name: the folder its checkout takes in a session."`
}

// TaskPreparationTokenParam identifies an unclaimed speculative task workspace.
type TaskPreparationTokenParam struct {
	Token string `path:"token" description:"Opaque speculative task-worktree token."`
}

// AgentIDParam is the {agent} path parameter for one-agent catalog probes.
type AgentIDParam struct {
	Agent string `path:"agent" description:"Agent adapter identifier."`
}

// UnavailableChatAgentsQuery names the agents to check.
type UnavailableChatAgentsQuery struct {
	Agents string `query:"agents" description:"Comma-separated agent adapter identifiers."`
}

// UnavailableChatAgentsResponse lists agents whose chat adapter is missing.
type UnavailableChatAgentsResponse struct {
	Agents []UnavailableChatAgent `json:"agents"`
}

// UnavailableChatAgent is one agent that cannot run a chat, and why.
type UnavailableChatAgent struct {
	Agent  string `json:"agent"`
	Reason string `json:"reason"`
}

// ChatPermissionModesResponse lists, for each asked agent that can run a chat,
// the permission modes it runs in, and why each asked agent whose Chat check
// failed is not listed, so a client can say so instead of waiting on it.
type ChatPermissionModesResponse struct {
	Agents      []ChatAgentPermissionModes `json:"agents"`
	Unavailable []UnavailableChatAgent     `json:"unavailable,omitempty" description:"Asked agents whose Chat readiness check failed, with the reason. An agent with no Chat driver is left out of both lists."`
}

// ChatAgentPermissionModes is one agent's permission modes, strictest first; a
// switch to it from a chat in another mode starts it in the first.
type ChatAgentPermissionModes struct {
	Agent string   `json:"agent"`
	Modes []string `json:"modes"`
}

// PrewarmChatAgentResponse acknowledges a background Chat readiness check.
type PrewarmChatAgentResponse struct {
	Agent string `json:"agent" description:"Agent adapter identifier whose Chat check was started."`
}

// ListAgentAuthPlansResponse is the display-safe authentication catalog.
type ListAgentAuthPlansResponse struct {
	Plans []agentauth.Plan `json:"plans"`
}

// AgentEndpointResponse returns a harness's display-safe custom endpoint
// status. The API key is never echoed.
type AgentEndpointResponse struct {
	Endpoint harnessendpoint.Status `json:"endpoint"`
}

// StartAgentAuthResponse returns the native terminal opened for authentication.
type StartAgentAuthResponse struct {
	AgentID       string                `json:"agentId"`
	Action        agentauth.Action      `json:"action"`
	Guidance      string                `json:"guidance,omitempty"`
	TerminalInput string                `json:"terminalInput,omitempty"`
	Terminal      ShellTerminalResponse `json:"terminal"`
}

// StartAgentUILoginRequest selects a reviewed login method. Credentials are
// never returned in operation responses; model is required by some key flows.
type StartAgentUILoginRequest struct {
	Method string `json:"method"`
	Secret string `json:"secret,omitempty"`
	Model  string `json:"model,omitempty"`
	// Device also publishes a provider key to the OS user environment; when
	// omitted the key keeps its current setting.
	Device *bool `json:"device,omitempty"`
	// Provider is the catalog provider a provider_key login configures.
	Provider  string                  `json:"provider,omitempty"`
	Reference *domain.SecretReference `json:"reference,omitempty"`
}

// CatalogProviderParam names one provider in a harness's own catalog.
type CatalogProviderParam struct {
	Provider string `path:"provider" description:"Provider ID from the harness's catalog."`
}

// RecordAgentSignInResponse names the AO-saved key the daemon stopped passing
// the harness after its sign-in, if any.
type RecordAgentSignInResponse struct {
	ReleasedKey string `json:"releasedKey,omitempty"`
}

// ListCatalogProvidersResponse lists the key-only providers in a harness's
// own provider catalog.
type ListCatalogProvidersResponse struct {
	Providers []agentauth.CatalogProvider `json:"providers"`
}

// ListCatalogModelsResponse lists a catalog provider's model IDs.
type ListCatalogModelsResponse struct {
	Models []string `json:"models"`
}

// ProviderKeyNameParam names one reviewed provider environment variable.
type ProviderKeyNameParam struct {
	Name string `path:"name" description:"Provider environment variable, such as ANTHROPIC_API_KEY."`
}

// RemoveProviderKeyQuery optionally binds removal to an observed key revision.
type RemoveProviderKeyQuery struct {
	Revision string `query:"revision,omitempty" description:"Observed credential revision from GET /api/v1/agents/provider-keys. When set, removal fails with 409 if the stored key changed."`
}

// ListProviderKeysResponse lists display-safe provider key state.
type ListProviderKeysResponse struct {
	Keys []agentauth.ProviderKey `json:"keys"`
}

// SaveProviderKeyRequest stores a key, or keeps the saved one when secret is
// omitted, and sets whether it is published to the OS user environment.
type SaveProviderKeyRequest struct {
	Secret string `json:"secret,omitempty"`
	Device bool   `json:"device"`
}

// CheckProviderKeyRequest checks secret, the key at a 1Password reference, or
// the saved key when both are omitted.
type CheckProviderKeyRequest struct {
	Secret    string                  `json:"secret,omitempty"`
	Reference *domain.SecretReference `json:"reference,omitempty"`
}

// AgentLoginActionRequest selects a fixed navigation action, or a digit 1-9
// for a recognized numbered native login menu. It never carries terminal
// bytes or credentials.
type AgentLoginActionRequest struct {
	Action string `json:"action" enum:"previous,next,select,1,2,3,4,5,6,7,8,9"`
	// Option is the label the user chose for a numbered action; the daemon
	// refuses the action when the menu now offers something else there.
	Option string `json:"option,omitempty" maxLength:"256"`
}

// SubmitAgentUILoginCodeRequest supplies a one-time native fallback code.
type SubmitAgentUILoginCodeRequest struct {
	Code string `json:"code"`
}

// AgentUILoginIDParam scopes an in-memory login operation to one harness.
type AgentUILoginIDParam struct {
	OperationID string `path:"operationId"`
}

// CodexAccountIDParam documents a Codex account route identifier.
type CodexAccountIDParam struct {
	AccountID string `path:"accountId" description:"AO Codex account identifier."`
}

// CodexAccountLoginIDParam documents a Codex login operation route identifier.
type CodexAccountLoginIDParam struct {
	OperationID string `path:"operationId" description:"In-memory Codex account login operation identifier."`
}

// CodexAccountSwitchIDParam documents a durable Codex account switch identifier.
type CodexAccountSwitchIDParam struct {
	SwitchID string `path:"switchId" description:"Durable Codex account switch identifier."`
}

// ListProjectsResponse is the body of GET /api/v1/projects.
type ListProjectsResponse struct {
	Projects []projectsvc.Summary `json:"projects"`
}

// ProjectResponse is the { project } body shared by POST /projects (201).
type ProjectResponse struct {
	Project projectsvc.Project `json:"project"`
}

// ProjectReposResponse lists a project's repos.
type ProjectReposResponse struct {
	Repos []projectsvc.WorkspaceRepo `json:"repos"`
}

// ClonePrepareStreamEvent is the data of one server-sent event on
// POST /projects/clone/prepare/stream. Exactly one field is set: progress
// events arrive while git runs, and the last event carries the result or the
// error envelope the JSON route would have returned.
type ClonePrepareStreamEvent struct {
	Progress *projectsvc.CloneProgress          `json:"progress,omitempty"`
	Result   *projectsvc.ClonePreparationResult `json:"result,omitempty"`
	Error    *envelope.APIError                 `json:"error,omitempty"`
}

// GetProjectResponse is the { status, project } body of GET /projects/{id},
// where project is oneOf Project|Degraded discriminated by status.
type GetProjectResponse struct {
	Status  string            `json:"status" enum:"ok,degraded"`
	Project ProjectOrDegraded `json:"project"`
}

// ProjectOrDegraded is the discriminated `project` field: exactly one of
// Project/Degraded is set. It marshals as whichever is present (so the handler
// emits the right object) and exposes the oneOf variants to the spec reflector
// (so apispec.Build emits `oneOf: [Project, Degraded]`) — one type, both jobs.
type ProjectOrDegraded struct {
	Project  *projectsvc.Project
	Degraded *projectsvc.Degraded
}

// MarshalJSON encodes whichever variant is set (Project or Degraded).
func (p ProjectOrDegraded) MarshalJSON() ([]byte, error) {
	switch {
	case p.Degraded != nil:
		return json.Marshal(p.Degraded)
	case p.Project != nil:
		return json.Marshal(p.Project)
	default:
		// Unreachable in practice: the handler validates the GetResult via
		// newGetProjectResponse and writes a 500 before committing the 200
		// status, so this never encodes. Kept as a last-resort backstop —
		// erroring is still better than emitting a contract-breaking `null`,
		// though by here the status is already sent, so the real guard is
		// upstream.
		return nil, errEmptyProjectOrDegraded
	}
}

// errEmptyProjectOrDegraded marks a GetResult that set neither variant — a
// Manager-contract violation. newGetProjectResponse returns it so the handler
// can map it to a 500 before any response bytes are written.
var errEmptyProjectOrDegraded = errors.New("controllers: GetResult has neither Project nor Degraded set")

// JSONSchemaOneOf is read by swaggest's reflector (apispec.Build) to emit the
// oneOf for this field; it is not used at runtime.
func (ProjectOrDegraded) JSONSchemaOneOf() []interface{} {
	return []interface{}{projectsvc.Project{}, projectsvc.Degraded{}}
}

// newGetProjectResponse maps the internal GetResult onto the wire envelope —
// the explicit project→httpd boundary the result type exists for. It errors
// when the result sets neither variant, so the handler can return a clean 500
// BEFORE writing the 200 status rather than flushing a truncated body.
func newGetProjectResponse(res projectsvc.GetResult) (GetProjectResponse, error) {
	if res.Project == nil && res.Degraded == nil {
		return GetProjectResponse{}, errEmptyProjectOrDegraded
	}
	return GetProjectResponse{
		Status:  res.Status,
		Project: ProjectOrDegraded{Project: res.Project, Degraded: res.Degraded},
	}, nil
}

// SessionIDParam is the {sessionId} path parameter shared by session routes.
type SessionIDParam struct {
	SessionID string `path:"sessionId" description:"Session identifier, e.g. project-1."`
}

// PreviewFileQuery is the query string accepted by GET
// /api/v1/sessions/{sessionId}/preview/files/*.
type PreviewFileQuery struct {
	Source string `query:"source,omitempty" enum:"workspace,artifact" description:"File root to serve from. Defaults to the session workspace; artifact selects the session artifact directory."`
	Raw    bool   `query:"raw,omitempty" description:"When true, serve Markdown files as raw source instead of rendering them to HTML for Browser preview."`
	// Version reads a kept version instead of the live artifact file.
	ArtifactVersion int64 `query:"artifactVersion,omitempty" description:"With source=artifact, serve this saved version of the file instead of its current content." minimum:"1"`
}

// PRNumberParam is the associated pull-request number in Files routes.
type PRNumberParam struct {
	PRNumber int `path:"prNumber" description:"Associated pull request number." minimum:"1"`
}

// SessionInterfaceTransitionIDParam is the {transitionId} path parameter for a
// durable interface handoff.
type SessionInterfaceTransitionIDParam struct {
	TransitionID string `path:"transitionId" description:"Durable interface-transition identifier."`
}

// ListSessionsQuery is the query string accepted by GET /api/v1/sessions.
type ListSessionsQuery struct {
	Project          string `query:"project,omitempty" description:"Project id filter."`
	Active           *bool  `query:"active,omitempty" description:"When true, return non-terminated sessions; when false, return terminated sessions."`
	OrchestratorOnly *bool  `query:"orchestratorOnly,omitempty" description:"When true, return only orchestrator sessions."`
	Fresh            *bool  `query:"fresh,omitempty" description:"When true, return only fresh non-terminated sessions."`
	Kind             string `query:"kind,omitempty" enum:"worker,orchestrator,subagent" description:"Session kind filter. worker keeps every session that is not an orchestrator. Subagents are listed only with subagent."`
	Limit            int    `query:"limit,omitempty" minimum:"1" maximum:"200" description:"Page size. When set, sessions are ordered pinned first, then most recently updated, and nextCursor resumes the list. When omitted, every match is returned."`
	Cursor           string `query:"cursor,omitempty" description:"Opaque cursor returned by the previous page. Requires limit."`
	PRState          string `query:"prState,omitempty" enum:"open,draft,merged,closed" description:"Keep sessions owning a pull request in this state. The list is then ordered by when each session's newest such PR reached the state, and the response echoes prState and carries total."`
	ParentSessionID  string `query:"parentSessionId,omitempty" description:"Keep the sessions this session started."`
}

// CleanupSessionsQuery is the query string accepted by POST /api/v1/sessions/cleanup.
type CleanupSessionsQuery struct {
	Project string `query:"project,omitempty" description:"Project id filter. When omitted, clean terminated sessions across all projects."`
}

// ArtifactFileQuery is the query string accepted by DELETE /api/v1/sessions/{sessionId}/artifact-files.
type ArtifactFileQuery struct {
	Path string `query:"path" description:"Artifact-directory-relative file path, as listed in the session's artifactFiles."`
}

// UpdateArtifactFileRequest replaces one listed artifact file after verifying
// that the viewer's loaded copy is still current.
type UpdateArtifactFileRequest struct {
	Path                    string `json:"path" description:"Artifact-directory-relative file path, as listed in the session's artifactFiles."`
	Content                 string `json:"content" description:"The file's new UTF-8 text content."`
	ExpectedFileFingerprint string `json:"expectedFileFingerprint" description:"Hex SHA-256 of the file content the edit started from."`
}

// ArtifactFileResponse describes an artifact file after a write.
type ArtifactFileResponse struct {
	Path            string `json:"path"`
	Size            int64  `json:"size"`
	FileFingerprint string `json:"fileFingerprint" description:"Hex SHA-256 of the file's content."`
}

// WorkspaceFileQuery is the query string accepted by GET /api/v1/sessions/{sessionId}/workspace/file.
type WorkspaceFileQuery struct {
	Snapshot        bool   `query:"snapshot,omitempty" description:"Read the immutable review snapshot instead of the live worktree."`
	Branch          string `query:"branch,omitempty" description:"Local or remote-tracking branch to read without checkout."`
	PRNumber        int    `query:"prNumber,omitempty" description:"Associated pull request number."`
	SourceURL       string `query:"sourceUrl,omitempty" description:"Associated pull request URL."`
	ExpectedTipSHA  string `query:"expectedTipSha,omitempty" description:"Pinned source tip for snapshot reads. Must remain reachable from the selected source."`
	ExpectedBaseSHA string `query:"expectedBaseSha,omitempty" description:"Pinned comparison base for snapshot reads."`
	CommitSHAs      string `query:"commitShas,omitempty" description:"Comma-separated selected commit SHAs."`

	Path string `query:"path" description:"Session-worktree-relative file path."`
	// Section scopes the diff to one git-state section (see WorkspaceFileSections):
	// uncommitted compares the worktree against HEAD, staged compares the index
	// against HEAD, unstaged compares the worktree against the index. A file can
	// carry independent changes in both staged and unstaged. Omit (or pass
	// committed/untracked) to diff the worktree against the compare base, as
	// before this field existed.
	Section   string `query:"section,omitempty" enum:"uncommitted,committed,staged,unstaged,untracked" description:"Git-state section the file was opened from (see WorkspaceFileSections). uncommitted diffs the worktree against HEAD; staged diffs the index against HEAD; unstaged diffs the worktree against the index; omitted/committed/untracked diff the worktree against the compare base."`
	CommitSHA string `query:"commitSha,omitempty" description:"Exact commit SHA to read as an immutable committed-scope snapshot."`
}

// UpdateWorkspaceFileRequest replaces an existing text file after verifying
// that the viewer's source snapshot is still current.
type UpdateWorkspaceFileRequest struct {
	Path                    string `json:"path"`
	Content                 string `json:"content"`
	ExpectedFileFingerprint string `json:"expectedFileFingerprint"`
}

// WorkspaceFileBlobQuery is the query string accepted by GET /api/v1/sessions/{sessionId}/workspace/file/blob.
type WorkspaceFileBlobQuery struct {
	Snapshot        bool   `query:"snapshot,omitempty" description:"Read the immutable review snapshot instead of the live worktree."`
	Branch          string `query:"branch,omitempty" description:"Local or remote-tracking branch to read without checkout."`
	PRNumber        int    `query:"prNumber,omitempty" description:"Associated pull request number."`
	SourceURL       string `query:"sourceUrl,omitempty" description:"Associated pull request URL."`
	ExpectedTipSHA  string `query:"expectedTipSha,omitempty" description:"Pinned source tip for snapshot reads. Must remain reachable from the selected source."`
	ExpectedBaseSHA string `query:"expectedBaseSha,omitempty" description:"Pinned comparison base for snapshot reads."`
	CommitSHAs      string `query:"commitShas,omitempty" description:"Comma-separated selected commit SHAs."`

	CommitSHA string `query:"commitSha,omitempty" description:"Selected commit SHA."`
	// The handler rejects a missing path with WORKSPACE_PATH_REQUIRED, so mark it
	// required: query params carry no json tag, and requiredFromJSONTag only
	// derives `required` from those.
	Path string `query:"path" required:"true" description:"Session-worktree-relative file path."`
	Side string `query:"side,omitempty" enum:"before,after" description:"Which revision to read: the compare base (before) or the session worktree (after). Defaults to after."`
	V    string `query:"v,omitempty" description:"Cache-busting token. Ignored by the server; the response is never cached."`
}

// WorkspaceFileRevisionQuery selects one text-capable comparison side.
type WorkspaceFileRevisionQuery struct {
	Snapshot         bool   `query:"snapshot,omitempty" description:"Read the selected immutable comparison, including an empty commit range."`
	Path             string `query:"path" required:"true" description:"Session-worktree-relative file path."`
	Scope            string `query:"scope,omitempty" enum:"combined,uncommitted,committed,staged,unstaged,untracked" description:"Comparison scope. Defaults to combined."`
	Side             string `query:"side,omitempty" enum:"before,after" description:"Comparison side. Defaults to after."`
	WorkspaceVersion string `query:"workspaceVersion,omitempty" description:"Opaque workspace snapshot token used for consistency checks."`
	ExpectedRevision string `query:"expectedRevision,omitempty" description:"Opaque revision token used for optimistic consistency checks."`
	CommitSHA        string `query:"commitSha,omitempty" description:"Exact commit SHA for a committed-scope comparison. Cannot be combined with commitShas."`
	CommitSHAs       string `query:"commitShas,omitempty" description:"Comma-separated full SHAs (max 250) whose combined changes are compared. Requires the committed scope."`
	Branch           string `query:"branch,omitempty" description:"Local branch to read instead of the checked-out worktree. Requires the committed scope."`
	PRNumber         int    `query:"prNumber,omitempty" minimum:"1" description:"Associated pull request to read instead of the checked-out worktree. Requires the committed scope."`
	SourceURL        string `query:"sourceUrl,omitempty" description:"Stable URL of the pull request, for PRs that share a number. Requires prNumber."`
	ExpectedTipSHA   string `query:"expectedTipSha,omitempty" description:"The branch or pull request view's tipSha from its history. A moved tip fails with WORKSPACE_REF_MOVED."`
	ExpectedBaseSHA  string `query:"expectedBaseSha,omitempty" description:"The branch or pull request view's baseSha from its history. A moved base fails with WORKSPACE_REF_MOVED."`
}

// WorkspaceHistoryQuery selects whose history GET
// /api/v1/sessions/{sessionId}/workspace/history reads. With neither branch
// nor prNumber it reads the checked-out worktree.
type WorkspaceHistoryQuery struct {
	Branch    string `query:"branch,omitempty" description:"Local branch to read instead of the checked-out worktree. Read from revisions only; nothing is checked out."`
	PRNumber  int    `query:"prNumber,omitempty" minimum:"1" description:"Associated pull request to read instead of the checked-out worktree."`
	SourceURL string `query:"sourceUrl,omitempty" description:"Stable URL of the pull request, for PRs that share a number. Requires prNumber."`
}

// PRFilesQuery selects the associated pull request when multiple providers or
// repositories can have the same pull-request number.
type PRFilesQuery struct {
	SourceURL string `query:"sourceUrl,omitempty" description:"Stable URL of the selected associated pull request."`
}

// PRFileQuery identifies one file in an associated pull request.
type PRFileQuery struct {
	Path         string `query:"path" required:"true" description:"Repository-relative file path."`
	PreviousPath string `query:"previousPath,omitempty" description:"Previous repository-relative path supplied by the selected PR file summary for rename detection."`
	SourceURL    string `query:"sourceUrl,omitempty" description:"Stable URL of the selected associated pull request."`
	CommitSHA    string `query:"commitSha,omitempty" description:"Exact SHA of one of the pull request's commits; reads that commit's change instead of the whole pull request."`
}

// PRFileRevisionQuery selects one immutable side of a pull-request comparison.
type PRFileRevisionQuery struct {
	Path      string `query:"path" required:"true" description:"Repository-relative file path."`
	Side      string `query:"side,omitempty" enum:"before,after" description:"Comparison side. Defaults to after."`
	SourceURL string `query:"sourceUrl,omitempty" description:"Stable URL of the selected associated pull request."`
	CommitSHA string `query:"commitSha,omitempty" description:"Exact SHA of one of the pull request's commits; before is its first parent, after is the commit."`
}

// WorkspaceSearchQuery is the query string accepted by the workspace path search.
type WorkspaceSearchQuery struct {
	Query  string `query:"query" required:"true" description:"Case-insensitive path substring."`
	Cursor string `query:"cursor,omitempty" description:"Opaque pagination cursor returned by the previous page."`
	Limit  int    `query:"limit,omitempty" minimum:"1" maximum:"100" description:"Maximum results. Defaults to 50."`
}

// WorkspaceContentSearchQuery is the query string accepted by GET /api/v1/sessions/{sessionId}/workspace/search/content.
type WorkspaceContentSearchQuery struct {
	Query string `query:"query" required:"true" description:"Words to find in file contents, case-insensitive and in any order."`
}

// ConversationSearchQuery is the query string accepted by GET /api/v1/conversations/search.
type ConversationSearchQuery struct {
	Query string `query:"query" required:"true" description:"Words to find in chat messages, matched by word form."`
}

// WorkspaceResolveQuery is the query string accepted by GET /api/v1/sessions/{sessionId}/workspace/resolve.
type WorkspaceResolveQuery struct {
	Path string `query:"path" required:"true" description:"Absolute or workspace-relative file path to classify."`
}

// MemoryFileQuery is the query string accepted by GET /api/v1/sessions/{sessionId}/memory/file.
type MemoryFileQuery struct {
	Path   string `query:"path" required:"true" description:"Memory-relative file path to read."`
	RootID string `query:"rootId,omitempty" description:"Opaque memory root identifier from workspace/resolve."`
}

// UpdateMemoryFileRequest replaces one existing text file inside an allowed session or project memory root.
type UpdateMemoryFileRequest struct {
	Path                    string `json:"path" required:"true"`
	Content                 string `json:"content"`
	ExpectedFileFingerprint string `json:"expectedFileFingerprint" required:"true"`
	RootID                  string `json:"rootId,omitempty" description:"Opaque memory root identifier from workspace/resolve."`
}

// WorkspaceTreeQuery is the query string accepted by GET /api/v1/sessions/{sessionId}/workspace/tree.
type WorkspaceTreeQuery struct {
	Filter          string `query:"filter,omitempty" description:"Case-insensitive path search across the selected snapshot."`
	CommitSHA       string `query:"commitSha,omitempty" description:"Selected commit SHA."`
	Snapshot        bool   `query:"snapshot,omitempty" description:"Read the immutable review snapshot instead of the live worktree."`
	Branch          string `query:"branch,omitempty" description:"Local or remote-tracking branch to read without checkout."`
	PRNumber        int    `query:"prNumber,omitempty" description:"Associated pull request number."`
	SourceURL       string `query:"sourceUrl,omitempty" description:"Associated pull request URL."`
	ExpectedTipSHA  string `query:"expectedTipSha,omitempty" description:"Pinned source tip for snapshot reads. Must remain reachable from the selected source."`
	ExpectedBaseSHA string `query:"expectedBaseSha,omitempty" description:"Pinned comparison base for snapshot reads."`
	CommitSHAs      string `query:"commitShas,omitempty" description:"Comma-separated selected commit SHAs."`

	Path string `query:"path,omitempty" description:"Directory path relative to the session workspace root. Empty or omitted lists the root."`
}

// ListWorkspaceTreeResponse is the body of GET /api/v1/sessions/{sessionId}/workspace/tree.
// Unlike ListWorkspaceFilesResponse (every changed file, whole worktree), this
// is one directory level of the full worktree — tracked and
// untracked-but-not-ignored — for lazily expanding a file explorer.
type ListWorkspaceTreeResponse struct {
	Snapshot  bool                 `json:"snapshot,omitempty" description:"True only when the tree was read from the requested immutable snapshot."`
	SessionID domain.SessionID     `json:"sessionId"`
	Path      string               `json:"path"`
	Entries   []WorkspaceTreeEntry `json:"entries"`
	Truncated bool                 `json:"truncated"`
}

// ListWorkspaceFilePathsResponse is the body of GET /api/v1/sessions/{sessionId}/workspace/paths.
type ListWorkspaceFilePathsResponse struct {
	SessionID domain.SessionID `json:"sessionId"`
	Paths     []string         `json:"paths"`
	Truncated bool             `json:"truncated"`
}

// WorkspaceTreeEntry is one immediate child of a listed directory.
type WorkspaceTreeEntry struct {
	Name string                            `json:"name"`
	Path string                            `json:"path"`
	Type sessionsvc.WorkspaceTreeEntryType `json:"type" enum:"file,dir"`
	// Status is set for files only; omitted for directories.
	Status sessionsvc.WorkspaceFileStatus `json:"status,omitempty" enum:"unmodified,modified,added,deleted,renamed"`
	// HasChanges is set for directories only: true when a descendant file is
	// non-unmodified, so a collapsed folder can still show it contains changes.
	HasChanges bool  `json:"hasChanges,omitempty"`
	Size       int64 `json:"size,omitempty"`
	Binary     bool  `json:"binary,omitempty"`
}

// SessionView is the session wire shape: the domain read model plus the
// display-safe branch name and the session's attributed pull requests in the
// curated SessionPRFacts shape. One session can own many PRs (e.g. a stack), so
// prs is a list. The embedded domain.Session.Metadata and domain.Session.PRs
// fields are json:"-"; these curated fields are what serialize.
type SessionView struct {
	domain.Session
	URL    string `json:"url,omitempty" description:"Web address that opens this session in the Orchestrator app on a computer or phone, or offers to install it."`
	Branch string `json:"branch,omitempty"`
	// TerminalGeneration is an opaque renderer fence. A restarted controller
	// may deliberately reuse its terminal handle; clients must still discard the
	// old attachment when this value changes.
	TerminalGeneration string `json:"terminalGeneration,omitempty"`
	// StartedByUser is set when the user started the session themselves. On a
	// subagent it marks a chat they opened in a tab beside its parent session.
	StartedByUser bool `json:"startedByUser,omitempty"`
	// PreviewURL is the browser preview target the desktop app opens for this
	// session, set via POST /sessions/{sessionId}/preview. Empty (omitted) when
	// no preview has been requested. Pulled from the json:"-" domain Metadata.
	PreviewURL string `json:"previewUrl,omitempty"`
	// PreviewRevision bumps on every `ao preview` call (even when previewUrl is
	// unchanged) so the desktop browser panel can re-navigate / refresh on a
	// repeated preview of the same target. Pulled from the json:"-" domain
	// Metadata.
	PreviewRevision int64 `json:"previewRevision,omitempty"`
	// Model is the agent model this session resolved to at spawn time. Empty
	// means the agent's default model. Pulled from the json:"-" domain Metadata.
	Model string `json:"model,omitempty"`
	// RoleAgent is the agent the project named for this session's role when the
	// session's agent was last chosen, at spawn or by a switch. A project
	// setting that differs from it changed afterwards. Omitted for sessions
	// from before AO recorded it. Pulled from the json:"-" domain Metadata.
	RoleAgent domain.AgentHarness `json:"roleAgent,omitempty"`
	// ModelPending distinguishes Memcode endpoint discovery during a TUI spawn
	// from a completed launch that selected the provider default model.
	ModelPending bool `json:"modelPending,omitempty"`
	// Effort is the reasoning level resolved for this session at spawn time.
	// Empty means the provider default.
	Effort string `json:"effort,omitempty"`
	// LastUserMessageAt is the latest real user-authored task direction time.
	// Lifecycle and internal automation updates do not advance it.
	LastUserMessageAt *time.Time `json:"lastUserMessageAt,omitempty"`
	// LastInteractionAt includes human direction and same-project orchestrator messages.
	LastInteractionAt *time.Time `json:"lastInteractionAt,omitempty"`
	// ReplyAt is when the agent last finished a turn; absent before its first.
	ReplyAt *time.Time `json:"replyAt,omitempty"`
	// ReadAt is the reply position a client last reported as read.
	ReadAt *time.Time `json:"readAt,omitempty"`
	// Unread is set while a reply has not been read on any client.
	Unread bool `json:"unread"`
	// LatestMessage is one plain line of the session's newest transcript text:
	// the agent's latest reply, or the person's latest prompt before a reply.
	// Lists and single reads carry it; other session responses may omit it.
	LatestMessage string `json:"latestMessage,omitempty" maxLength:"160" description:"One plain line of the session's newest transcript text: the agent's latest reply, or the latest prompt before a reply."`
	// LastEventAt is when something a person would notice last happened: an
	// activity-state transition, a PR lifecycle or CI change, or a review
	// submission. Derived at read time; see domain.Session.LastEventAt.
	LastEventAt                   time.Time             `json:"lastEventAt"`
	PRs                           []SessionPRFacts      `json:"prs"`
	ArtifactFiles                 []SessionArtifactView `json:"artifactFiles,omitempty"`
	ArtifactDeleteKeepsOtherFiles bool                  `json:"artifactDeleteKeepsOtherFiles,omitempty" description:"Set when the kill route takes deleteArtifactFiles, so archiving deletes only the artifacts counted and keeps the other files in the session's artifact directory. Absent from a daemon that can only delete the whole directory."`
}

// SessionArtifactView is one inferred file artifact for a session.
type SessionArtifactView struct {
	// ID is the artifact's identity. It stays the same when the file is
	// renamed or moved; empty for a file AO has not tracked yet.
	ID          string                     `json:"id,omitempty"`
	DeleteToken string                     `json:"deleteToken,omitempty" description:"Opaque file identity to echo when archiving with deleteArtifactFiles."`
	Path        string                     `json:"path"`
	Name        string                     `json:"name"`
	Kind        domain.SessionArtifactKind `json:"kind" enum:"html,markdown,file"`
	Size        int64                      `json:"size"`
	UpdatedAt   time.Time                  `json:"updatedAt"`
	// Registered is set on a file the agent registered with ao artifact add. A
	// session with no registered file falls back to showing its root files.
	Registered bool `json:"registered,omitempty"`
	// PreviousPaths are the paths the artifact had before a rename, most
	// recent last, so a link that names one still opens it.
	PreviousPaths []string `json:"previousPaths,omitempty"`
	PreviewURL    string   `json:"previewUrl,omitempty"`
	// RawURL fetches this artifact's raw bytes on the artifact preview
	// origin — a distinct host from the workspace preview origin, so a
	// workspace-relative path can never collide with an artifact-relative
	// one. Set for every kind, unlike PreviewURL (html only, meant for
	// Browser navigation rather than a raw fetch).
	RawURL string `json:"rawUrl,omitempty"`
	// InlineURL frames this page inside the chat thread, from its own origin:
	// its files load same-origin there, but the daemon refuses that origin, so
	// unlike PreviewURL the page cannot call the daemon. HTML only.
	InlineURL string `json:"inlineUrl,omitempty"`
	ShareURL  string `json:"shareUrl,omitempty"`
	// ShareAccess is who ShareURL opens for, as last recorded: restricted or
	// anyone. Empty when not recorded; the link list then says.
	ShareAccess string `json:"shareAccess,omitempty" enum:"restricted,anyone"`
}

// RegisterArtifactsRequest is the body of POST
// /api/v1/sessions/{sessionId}/artifact-registrations.
type RegisterArtifactsRequest struct {
	Paths      []string `json:"paths" description:"Files or bundle directories in the session's artifact directory: absolute paths, or paths relative to it."`
	WorkingDir string   `json:"workingDir,omitempty" description:"The absolute folder the command ran in. When it is inside the artifact directory, a relative path is read from it if the file is there."`
}

// RegisterArtifactsResponse reports what a registration did, so the agent can
// see what stays unlisted.
type RegisterArtifactsResponse struct {
	Registered     []string `json:"registered" description:"The requested paths, relative to the artifact directory."`
	OtherFiles     int      `json:"otherFiles" description:"How many of the session's files are not registered."`
	OtherRootFiles []string `json:"otherRootFiles" description:"The unregistered files at the root of the artifact directory."`
}

// ListSessionsResponse is the body of GET /api/v1/sessions.
type ListSessionsResponse struct {
	Sessions []SessionView `json:"sessions"`
	// NextCursor resumes a paged list (limit set) after its last session.
	// Absent on the last page.
	NextCursor string `json:"nextCursor,omitempty"`
	// Archived is present when active=true: how many terminated sessions the
	// same project and kind filters would have matched, so a client can show
	// the archive's size without downloading it.
	Archived *SessionArchiveSummary `json:"archived,omitempty"`
	// PRState echoes the prState filter the list applied, so a client can tell
	// a daemon that filtered from one that ignored the parameter.
	PRState domain.PRState `json:"prState,omitempty" enum:"open,draft,merged,closed"`
	// Total is present with prState: how many sessions match across all pages.
	Total *int `json:"total,omitempty"`
	// Version is present with prState and names the whole filtered list (its
	// sessions and when each PR reached the state). Equal versions mean the
	// same list, so one page tells a client whether anything moved.
	Version string `json:"version,omitempty"`
}

// SessionArchiveSummary sizes the archive behind an active-only session list.
type SessionArchiveSummary struct {
	Total int `json:"total"`
	// ByProject counts per project id. Standalone sessions count under "".
	ByProject map[string]int `json:"byProject"`
}

// CloudSpawnRequest is the body of POST /api/v1/cloud-spawns: a session a Cloud
// session starts on this computer, sent through the relay.
type CloudSpawnRequest struct {
	ProjectID       domain.ProjectID    `json:"projectId"`
	Kind            domain.SessionKind  `json:"kind,omitempty" enum:"worker,orchestrator"`
	Harness         domain.AgentHarness `json:"harness,omitempty"`
	Prompt          string              `json:"prompt,omitempty" maxLength:"102400"`
	Mode            domain.SessionMode  `json:"mode,omitempty" enum:"chat,tui"`
	DisplayName     string              `json:"displayName,omitempty" maxLength:"100"`
	Model           string              `json:"model,omitempty" maxLength:"256"`
	Effort          string              `json:"effort,omitempty" maxLength:"32"`
	Branch          string              `json:"branch,omitempty"`
	ClientRequestID string              `json:"clientRequestId,omitempty" maxLength:"128"`
	// Walled means the owner must allow the Cloud session first. AO Cloud named it for the sandbox it replaced.
	Walled bool             `json:"walled"`
	Origin CloudSpawnOrigin `json:"origin"`
}

// CheckCloudAccessRequest is the body of POST /api/v1/cloud-access, sent through the relay.
type CheckCloudAccessRequest struct {
	Origin CloudSpawnOrigin `json:"origin"`
	// Request is what the Cloud session wants to do, shown to the owner.
	Request string `json:"request"`
}

// CloudAccessRequestsResponse lists the Cloud sessions waiting for the owner's answer, oldest first.
type CloudAccessRequestsResponse struct {
	Requests []domain.CloudAccessRequest `json:"requests"`
}

// AnswerCloudAccessRequest is the owner's answer to a waiting Cloud session.
type AnswerCloudAccessRequest struct {
	Allow bool `json:"allow"`
	// OutsideFeedback is the mark on the request the owner saw. A request that changed since keeps waiting.
	OutsideFeedback string `json:"outsideFeedback"`
}

// CloudSessionIDParam is the {cloudSessionId} path parameter.
type CloudSessionIDParam struct {
	SessionID string `path:"cloudSessionId" description:"AO Cloud session identifier."`
}

// CloudSpawnOrigin is the Cloud session that asked for the start.
type CloudSpawnOrigin struct {
	SessionID   string `json:"sessionId" minLength:"1" maxLength:"128"`
	OrgID       string `json:"orgId,omitempty" maxLength:"128"`
	Name        string `json:"name" maxLength:"200"`
	ProjectName string `json:"projectName" maxLength:"200"`
	// OutsideFeedback marks the newest feedback someone other than the owner gave the Cloud session or its workers.
	OutsideFeedback string `json:"outsideFeedback,omitempty" maxLength:"128"`
}

// SpawnSessionRequest is the body of POST /api/v1/sessions.
type SpawnSessionRequest struct {
	ClientRequestID string `json:"clientRequestId,omitempty" maxLength:"128"`
	// ProjectID is omitted for a standalone worker session.
	ProjectID domain.ProjectID `json:"projectId,omitempty"`
	IssueID   domain.IssueID   `json:"issueId,omitempty"`
	// ParentSessionID is supplied by `ao spawn` inside an AO session. The daemon
	// validates it before deriving inherited worker settings.
	ParentSessionID domain.SessionID       `json:"parentSessionId,omitempty"`
	TrackerProvider domain.TrackerProvider `json:"trackerProvider,omitempty" enum:"github,gitlab"`
	Kind            domain.SessionKind     `json:"kind,omitempty" enum:"worker,orchestrator,subagent"`
	// Isolation is where a subagent works: its parent's folder (shared, the
	// default) or its own worktree at the parent's commit.
	Isolation string `json:"isolation,omitempty" enum:"shared,worktree"`
	// SenderSessionID is the session whose agent starts this one, and wrote its
	// prompt. A subagent's result is sent to the parent only when it is the
	// parent; any other caller reads it from subagent-result.
	SenderSessionID domain.SessionID `json:"senderSessionId,omitempty"`
	// AwaitResult says the sender reads the subagent's result itself, so it
	// need not be able to receive it.
	AwaitResult bool                `json:"awaitResult,omitempty"`
	Harness     domain.AgentHarness `json:"harness,omitempty" enum:"claude-code,codex,aider,opencode,opencode-v2,grok,droid,amp,agy,crush,cursor,qwen,gemini,copilot,goose,auggie,continue,devin,cline,kimi,muse,kiro,kilocode,vibe,pi,kimchi,omp,fx,prime-agent,autohand,unreal-agent,codewhale,mimo-code,minimax-code,deepseek-harness,openhands,command-code,mastra-code,docker-agent,memcode,hermes,stakpak,open-interpreter,tau,perplexity,freebuff"`
	Branch      string              `json:"branch,omitempty"`
	// BaseBranch starts the session's branch from this branch instead of the
	// project's default, to stack its work on another pull request.
	BaseBranch string `json:"baseBranch,omitempty" maxLength:"255"`
	// Mode picks the conversation controller: chat talks to the agent over a
	// structured connection, tui opens the agent's native terminal interface.
	// Omitted resolves to the daemon-owned preference, which defaults to Chat for
	// new sessions and falls back to TUI when Chat is unavailable. The preference
	// never mutates existing sessions automatically; compatible sessions may later
	// switch through the durable interface-transition endpoint. An unsupported
	// explicit request fails rather than quietly producing the other kind of session.
	Mode domain.SessionMode `json:"mode,omitempty" enum:"chat,tui"`
	// ApprovalMode overrides the project/default policy for this spawn.
	ApprovalMode domain.PermissionMode `json:"approvalMode,omitempty" enum:"default,accept-edits,auto,bypass-permissions"`
	// Prompt is the opening message. A subagent started without one, from outside
	// any session, is a chat the user opens in a tab beside its parent session.
	Prompt string `json:"prompt,omitempty" maxLength:"102400"`
	// Model is an optional agent model override scoped to this single spawn. Empty
	// keeps the resolved project/role default. The daemon validates that the
	// selected harness can honor the model before launching.
	Model string `json:"model,omitempty" maxLength:"256"`
	// Effort is the optional reasoning level for the selected model.
	Effort string `json:"effort,omitempty" maxLength:"32"`
	// AccountID is the subscription account the agent starts on. Empty uses the
	// provider's default account.
	AccountID string `json:"accountId,omitempty" maxLength:"128"`
	// FastMode and AutoCompactWindow are a Chat session's starting Fast mode
	// and auto-compaction, saved with its new conversation. A terminal session
	// ignores them.
	FastMode          bool   `json:"fastMode,omitempty"`
	AutoCompactWindow string `json:"autoCompactWindow,omitempty" enum:"200k,500k,1m,off"`

	// RequestedOutput asks for a specific deliverable. artifact tells the worker to
	// write a file in its artifact directory instead of opening a PR. Omitted is
	// the ordinary task flow.
	RequestedOutput domain.RequestedOutput `json:"requestedOutput,omitempty" enum:"artifact"`
	// BrowserTemporary opens the session's browser signed out, separate from every
	// other session, and cleared when the session ends. A profile the user picks
	// for the session still wins.
	BrowserTemporary bool `json:"browserTemporary,omitempty"`
	// Folder files a worker in a sidebar folder as it is created: the id or name of a folder in the list that shows
	// it (its orchestrator's project when an orchestrator starts it, else its own project or the standalone
	// sessions). A name the list does not have makes the folder.
	Folder string `json:"folder,omitempty" maxLength:"80"`

	// DisplayName is the sidebar label for the session, capped at 100 characters.
	// `ao spawn --name` always sets it; other clients (e.g. the desktop new-task
	// dialog) may omit it and fall back to the session id in the read model.
	DisplayName string `json:"displayName,omitempty" maxLength:"100"`
	// DisplayNameExplicit says displayName was deliberately chosen, so it wins
	// over a terminal program's title. Omit it for a name derived from the prompt.
	DisplayNameExplicit bool `json:"displayNameExplicit,omitempty"`
	// TerminateOnPRMerge explicitly sets whether this session auto-terminates
	// when its PR is merged. Nil falls back to project/global defaults.
	TerminateOnPRMerge *bool `json:"terminateOnPrMerge,omitempty"`
	// Attachments are files pasted or dropped into the task brief. Each carries
	// its bytes as standard base64 (no data: URL prefix). The daemon writes them
	// into the session worktree and appends path references to the prompt.
	Attachments []AttachmentInput `json:"attachments,omitempty"`
	// Async answers as soon as a project Chat session is addressable: the
	// session reads as provisioning with its prompt queued, and the worktree,
	// setup and agent start in the background. Clients follow provisionState
	// to learn whether the start succeeded. Ignored for standalone and TUI
	// sessions, which always start before the response.
	Async bool `json:"async,omitempty"`
}

// AttachmentInput is one file attached to a spawn, delegate, stage, or send
// request.
type AttachmentInput struct {
	// MimeType is the browser-reported content type (e.g. "image/png"). Used to
	// derive the on-disk file extension. Explicitly blocked types are rejected.
	MimeType string `json:"mimeType,omitempty"`
	// Data is the raw file bytes, standard base64-encoded, without any
	// "data:...;base64," prefix. For small files; a large one is streamed
	// first through POST /api/v1/attachment-uploads and named by UploadID.
	Data string `json:"data,omitempty"`
	// UploadID names a file streamed in through POST /api/v1/attachment-uploads,
	// in place of Data.
	UploadID string `json:"uploadId,omitempty"`
}

// AttachmentUploadResponse is the body of POST /api/v1/attachment-uploads.
type AttachmentUploadResponse struct {
	// UploadID is what an attachment names, as uploadId, in place of inline data.
	UploadID string `json:"uploadId"`
	// Bytes is the size of the file as written.
	Bytes int64 `json:"bytes"`
}

// SessionResponse is the { session } body shared by session reads and updates.
type SessionResponse struct {
	Session SessionView `json:"session"`
}

// SpawnSessionResponse includes ephemeral measurements of the final assembled
// prompt texts. The fields are required so a measured zero remains distinct
// from a response that never measured prompt sizes.
type SpawnSessionResponse struct {
	Session           SessionView `json:"session"`
	PromptBytes       int         `json:"promptBytes"`
	SystemPromptBytes int         `json:"systemPromptBytes"`
}

// StageSessionAttachmentsRequest attaches files to a session that is already
// running, for a caller that will name the returned paths in its next message.
type StageSessionAttachmentsRequest struct {
	// Attachments each carry their bytes as standard base64 (no data: URL
	// prefix) or name an upload. The same count and blocked-type rules as spawn apply.
	Attachments []AttachmentInput `json:"attachments"`
	// Draft leases the files to an unsent draft: a file no accepted message
	// names is deleted once the draft releases it or stops renewing it. Omitted,
	// files are kept until the session is deleted.
	Draft bool `json:"draft,omitempty"`
}

// UpdateSessionAttachmentLeasesRequest gives up and keeps draft-staged files.
type UpdateSessionAttachmentLeasesRequest struct {
	// Release names staged paths the draft no longer holds. A path an accepted
	// message names, or one staged without a lease, is never deleted.
	Release []string `json:"release,omitempty"`
	// Renew names staged paths the draft still holds, so they do not expire.
	Renew []string `json:"renew,omitempty"`
}

// UpdateSessionAttachmentLeasesResponse reports renewed paths that are gone.
type UpdateSessionAttachmentLeasesResponse struct {
	// Missing lists the renewed paths that no longer have a stored file.
	Missing []string `json:"missing"`
}

// StageSessionAttachmentsResponse is where the files were written.
type StageSessionAttachmentsResponse struct {
	SessionID domain.SessionID `json:"sessionId"`
	// Paths are worktree-relative and forward-slashed, in the order submitted. They
	// are what the agent can actually open, so a client must send these verbatim
	// rather than a display form of them.
	Paths []string `json:"paths"`
}

// ListWorkspaceFilesResponse is the body of GET /api/v1/sessions/{sessionId}/workspace/files.
type ListWorkspaceFilesResponse struct {
	SessionID        domain.SessionID                `json:"sessionId"`
	WorkspaceVersion string                          `json:"workspaceVersion"`
	CompareBaseSHA   string                          `json:"compareBaseSha,omitempty"`
	CompareBaseRef   string                          `json:"compareBaseRef,omitempty"`
	CompareMode      sessionsvc.WorkspaceCompareMode `json:"compareMode,omitempty" enum:"base,head_fallback"`
	Files            []WorkspaceFileSummary          `json:"files"`
	Truncated        bool                            `json:"truncated"`
	// Sections groups the same working tree into git-state sections. Only
	// populated for single-repo sessions; empty for workspace-project
	// (multi-repo) and scratch sessions.
	Sections WorkspaceFileSections `json:"sections"`
	// Commits are the commits between the compare base and HEAD, newest first.
	Commits          []WorkspaceCommitSummary `json:"commits"`
	CommitsTruncated bool                     `json:"commitsTruncated,omitempty" description:"True when older commits were left out of commits: the list keeps the newest 250, and stops at the last commit whose changes fit the daemon's size cap."`
	Summary          WorkspaceSummary         `json:"summary"`
	// Degraded indicates that the primary file list is available but optional
	// Git-state enrichment failed and can be retried.
	Degraded     bool   `json:"degraded"`
	DegradedCode string `json:"degradedCode,omitempty"`
	// Ahead and Behind are omitted when no push/pull data is available (no
	// upstream, detached HEAD).
	Ahead  *int `json:"ahead,omitempty"`
	Behind *int `json:"behind,omitempty"`
}

// WorkspaceManifestResponse is the compact, latency-sensitive response used
// for the initial Changes paint. Complete repository inventory and commit
// history remain on their dedicated/legacy routes.
type WorkspaceManifestResponse struct {
	SessionID        domain.SessionID                `json:"sessionId"`
	WorkspaceVersion string                          `json:"workspaceVersion"`
	CompareBaseSHA   string                          `json:"compareBaseSha,omitempty"`
	CompareBaseRef   string                          `json:"compareBaseRef,omitempty"`
	CompareMode      sessionsvc.WorkspaceCompareMode `json:"compareMode,omitempty" enum:"base,head_fallback"`
	Files            []WorkspaceFileSummary          `json:"files"`
	Sections         WorkspaceFileSections           `json:"sections"`
	Summary          WorkspaceSummary                `json:"summary"`
	Truncated        bool                            `json:"truncated"`
	Stale            bool                            `json:"stale"`
	Refreshing       bool                            `json:"refreshing"`
	Degraded         bool                            `json:"degraded"`
	DegradedCode     string                          `json:"degradedCode,omitempty"`
}

// WorkspaceHistoryResponse is lazy commit/upstream metadata for the review
// header. It is intentionally separate from the first-paint manifest.
type WorkspaceHistoryResponse struct {
	SessionID        domain.SessionID         `json:"sessionId"`
	View             WorkspaceViewResponse    `json:"view"`
	Commits          []WorkspaceCommitSummary `json:"commits"`
	CommitsTruncated bool                     `json:"commitsTruncated,omitempty"`
	RangeSummary     *WorkspaceSummary        `json:"rangeSummary,omitempty" description:"Totals for All commits. Views only."`
	Ahead            *int                     `json:"ahead,omitempty" description:"Checked-out view only."`
	Behind           *int                     `json:"behind,omitempty" description:"Checked-out view only."`
}

// WorkspaceViewResponse describes whose history a workspace read covers.
type WorkspaceViewResponse struct {
	Kind      sessionsvc.WorkspaceViewKind  `json:"kind" enum:"checked_out,branch,pull_request"`
	Name      string                        `json:"name,omitempty" description:"Branch name, or the pull request's source branch."`
	TipSHA    string                        `json:"tipSha,omitempty" description:"Fence a later view read with it as expectedTipSha."`
	BaseSHA   string                        `json:"baseSha,omitempty" description:"Set only in since_base mode. Fence a later view read with it as expectedBaseSha."`
	BaseRef   string                        `json:"baseRef,omitempty"`
	RangeMode sessionsvc.WorkspaceRangeMode `json:"rangeMode" enum:"since_base,recent" description:"since_base lists the commits since baseSha; recent lists the newest 50 first-parent commits of a default branch, or of a branch with no default branch to measure from."`
}

// WorkspaceBranchesResponse lists the branches a session's review can read.
type WorkspaceBranchesResponse struct {
	SessionID     domain.SessionID          `json:"sessionId"`
	Supported     bool                      `json:"supported" description:"False for scratch sessions, which have no Git history."`
	DefaultBranch string                    `json:"defaultBranch,omitempty"`
	Branches      []WorkspaceBranchResponse `json:"branches" description:"The checked-out row first, then the rest newest first; at most 200 rows."`
	Truncated     bool                      `json:"truncated"`
}

// WorkspaceBranchResponse is one branch a review can read. A local branch
// with a pull request is only annotated with it; a pull request whose source
// branch is not local gets a row of its own.
type WorkspaceBranchResponse struct {
	Kind       sessionsvc.WorkspaceBranchKind `json:"kind" enum:"local,remote,pull_request" description:"local reads as a branch view (or the checked-out worktree); pull_request reads as a pull request view."`
	Name       string                         `json:"name" description:"Branch name, the pull request's source branch, or empty for a detached HEAD."`
	TipSHA     string                         `json:"tipSha,omitempty"`
	UpdatedAt  *time.Time                     `json:"updatedAt,omitempty" description:"The tip's committer time, or the pull request's last update."`
	CheckedOut bool                           `json:"checkedOut"`
	Detached   bool                           `json:"detached,omitempty"`
	IsDefault  bool                           `json:"isDefault"`
	PRNumber   int                            `json:"prNumber,omitempty"`
	PRURL      string                         `json:"prUrl,omitempty" description:"Pass as sourceUrl with prNumber to read a pull_request row."`
	PRTitle    string                         `json:"prTitle,omitempty"`
}

// ListPRFilesResponse is the exact base...head changed-file set for one PR.
type ListPRFilesResponse struct {
	SessionID domain.SessionID       `json:"sessionId"`
	Files     []WorkspaceFileSummary `json:"files"`
	// Commits are the pull request's own commits (base..head), newest first.
	// File sizes are not read for commit files.
	Commits          []WorkspaceCommitSummary `json:"commits"`
	CommitsTruncated bool                     `json:"commitsTruncated,omitempty" description:"True when older commits were left out of commits: the list keeps the newest 250, and stops at the last commit whose changes fit the daemon's size cap."`
	Truncated        bool                     `json:"truncated"`
	Summary          WorkspaceSummary         `json:"summary"`
}

// WorkspaceFileSections groups a session workspace's changed files by git
// state: uncommitted (worktree vs HEAD, untracked files included), staged
// (index vs HEAD), unstaged (worktree vs index), untracked, and committed
// (HEAD vs the compare base). A partially staged file can appear in both
// staged and unstaged, but only once in uncommitted.
type WorkspaceFileSections struct {
	Uncommitted []WorkspaceFileSummary `json:"uncommitted" description:"Worktree vs HEAD, untracked files included. Always present; a response without it comes from an older daemon."`
	Staged      []WorkspaceFileSummary `json:"staged"`
	Unstaged    []WorkspaceFileSummary `json:"unstaged"`
	Untracked   []WorkspaceFileSummary `json:"untracked"`
	Committed   []WorkspaceFileSummary `json:"committed"`
}

// WorkspaceCommitSummary is one commit between the compare base and HEAD.
type WorkspaceCommitSummary struct {
	SHA       string                 `json:"sha"`
	Subject   string                 `json:"subject"`
	Author    string                 `json:"author"`
	Timestamp time.Time              `json:"timestamp"`
	Files     []WorkspaceFileSummary `json:"files"`
}

// WorkspaceSummary aggregates a session workspace's base..worktree diff into
// totals for the Files panel header.
type WorkspaceSummary struct {
	Files     int `json:"files"`
	Additions int `json:"additions"`
	Deletions int `json:"deletions"`
}

// WorkspaceFileSummary is one file row in the session workspace browser.
type WorkspaceFileSummary struct {
	Path            string                         `json:"path"`
	PreviousPath    string                         `json:"previousPath,omitempty"`
	Status          sessionsvc.WorkspaceFileStatus `json:"status" enum:"unmodified,modified,added,deleted,renamed"`
	Additions       int                            `json:"additions"`
	Deletions       int                            `json:"deletions"`
	Size            int64                          `json:"size"`
	Binary          bool                           `json:"binary"`
	Editable        bool                           `json:"editable"`
	FileFingerprint string                         `json:"fileFingerprint"`
}

// WorkspaceFileResponse is the body of GET /api/v1/sessions/{sessionId}/workspace/file.
type WorkspaceFileResponse struct {
	Historical       bool                            `json:"historical,omitempty" description:"True only for a read-only revision, never a live worktree file."`
	SessionID        domain.SessionID                `json:"sessionId"`
	Path             string                          `json:"path"`
	PreviousPath     string                          `json:"previousPath,omitempty"`
	Status           sessionsvc.WorkspaceFileStatus  `json:"status" enum:"unmodified,modified,added,deleted,renamed"`
	Additions        int                             `json:"additions"`
	Deletions        int                             `json:"deletions"`
	Size             int64                           `json:"size"`
	Binary           bool                            `json:"binary"`
	Deleted          bool                            `json:"deleted"`
	Editable         bool                            `json:"editable"`
	ImageMediaType   string                          `json:"imageMediaType,omitempty"`
	Content          string                          `json:"content"`
	ContentTruncated bool                            `json:"contentTruncated"`
	Diff             string                          `json:"diff"`
	DiffTruncated    bool                            `json:"diffTruncated"`
	CompareBaseSHA   string                          `json:"compareBaseSha,omitempty"`
	CompareBaseRef   string                          `json:"compareBaseRef,omitempty"`
	CompareMode      sessionsvc.WorkspaceCompareMode `json:"compareMode,omitempty" enum:"base,head_fallback"`
	WorkspaceVersion string                          `json:"workspaceVersion"`
	FileFingerprint  string                          `json:"fileFingerprint"`
}

// WorkspaceDiffRequest requests renderer-independent unified patches.
type WorkspaceDiffRequest struct {
	Scope            string   `json:"scope" enum:"combined,uncommitted,committed,staged,unstaged,untracked"`
	Paths            []string `json:"paths" minItems:"1" maxItems:"100"`
	ContextLines     int      `json:"contextLines" minimum:"0" maximum:"20"`
	IgnoreWhitespace bool     `json:"ignoreWhitespace"`
	WorkspaceVersion string   `json:"workspaceVersion,omitempty"`
	CommitSHA        string   `json:"commitSha,omitempty" description:"Exact commit SHA for a committed-scope comparison. Cannot be combined with commitShas."`
	CommitSHAs       []string `json:"commitShas,omitempty" maxItems:"250" description:"Full SHAs whose combined changes are compared. Requires the committed scope."`
	Branch           string   `json:"branch,omitempty" description:"Local branch to read instead of the checked-out worktree. Requires the committed scope."`
	PRNumber         int      `json:"prNumber,omitempty" minimum:"1" description:"Associated pull request to read instead of the checked-out worktree. Requires the committed scope."`
	SourceURL        string   `json:"sourceUrl,omitempty" description:"Stable URL of the pull request, for PRs that share a number. Requires prNumber."`
	ExpectedTipSHA   string   `json:"expectedTipSha,omitempty" description:"The view's tipSha from its history. A moved tip fails with WORKSPACE_REF_MOVED."`
	ExpectedBaseSHA  string   `json:"expectedBaseSha,omitempty" description:"The view's baseSha from its history. A moved base fails with WORKSPACE_REF_MOVED."`
}

// WorkspaceCommitSelectionRequest asks for the combined changed files of
// ticked commits in a view, or of its whole range.
type WorkspaceCommitSelectionRequest struct {
	Branch           string   `json:"branch,omitempty" description:"Local branch to read instead of the checked-out worktree."`
	PRNumber         int      `json:"prNumber,omitempty" minimum:"1" description:"Associated pull request to read instead of the checked-out worktree."`
	SourceURL        string   `json:"sourceUrl,omitempty" description:"Stable URL of the pull request, for PRs that share a number. Requires prNumber."`
	ExpectedTipSHA   string   `json:"expectedTipSha,omitempty" description:"The view's tipSha from its history. A moved tip fails with WORKSPACE_REF_MOVED."`
	ExpectedBaseSHA  string   `json:"expectedBaseSha,omitempty" description:"The view's baseSha from its history. A moved base fails with WORKSPACE_REF_MOVED."`
	CommitSHAs       []string `json:"commitShas" maxItems:"250" description:"Full SHAs. Empty = the whole range (All commits)."`
	WorkspaceVersion string   `json:"workspaceVersion,omitempty" description:"Fence for checked-out selections."`
}

// WorkspaceCommitSelectionResponse is the combined changed-file set of a
// commit selection. Commits that cannot be combined are not an error: the
// response has combinable false, no files, and a conflict.
type WorkspaceCommitSelectionResponse struct {
	SessionID  domain.SessionID                 `json:"sessionId"`
	TipSHA     string                           `json:"tipSha"`
	BaseSHA    string                           `json:"baseSha,omitempty"`
	Contiguous bool                             `json:"contiguous" description:"True when the commits form one unbroken range."`
	Combinable bool                             `json:"combinable"`
	Conflict   *WorkspaceCommitConflictResponse `json:"conflict,omitempty"`
	Files      []WorkspaceFileSummary           `json:"files"`
	Summary    WorkspaceSummary                 `json:"summary"`
	Truncated  bool                             `json:"truncated"`
}

// WorkspaceCommitConflictResponse names why ticked commits cannot be combined.
type WorkspaceCommitConflictResponse struct {
	CommitSHA string                                   `json:"commitSha" description:"The ticked commit whose changes did not apply."`
	Paths     []string                                 `json:"paths" description:"Up to 20 paths that did not apply."`
	Reason    sessionsvc.WorkspaceCommitConflictReason `json:"reason" enum:"conflict,unsupported_history"`
}

// WorkspaceDiffDeferredResponse describes a file omitted from an initial patch.
type WorkspaceDiffDeferredResponse struct {
	Path   string `json:"path"`
	Reason string `json:"reason" enum:"binary,oversized,generated,long_line,budget_exceeded"`
}

// WorkspaceDiffGroupResponse is one repository-local grouped patch.
type WorkspaceDiffGroupResponse struct {
	Repository    string                          `json:"repository,omitempty"`
	Patch         string                          `json:"patch"`
	Truncated     bool                            `json:"truncated"`
	IncludedPaths []string                        `json:"includedPaths"`
	Deferred      []WorkspaceDiffDeferredResponse `json:"deferred"`
	Errors        []WorkspaceDiffErrorResponse    `json:"errors"`
}

// WorkspaceDiffErrorResponse is a redacted repository-local patch failure.
type WorkspaceDiffErrorResponse struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// WorkspaceDiffsResponse returns renderer-independent patches for one snapshot.
type WorkspaceDiffsResponse struct {
	SessionID        domain.SessionID             `json:"sessionId"`
	WorkspaceVersion string                       `json:"workspaceVersion"`
	Groups           []WorkspaceDiffGroupResponse `json:"groups"`
}

// WorkspaceFileRevisionResponse returns one bounded side of a file comparison.
type WorkspaceFileRevisionResponse struct {
	SessionID        domain.SessionID                 `json:"sessionId"`
	Path             string                           `json:"path"`
	Side             sessionsvc.WorkspaceFileBlobSide `json:"side" enum:"before,after"`
	Revision         string                           `json:"revision,omitempty"`
	WorkspaceVersion string                           `json:"workspaceVersion"`
	MediaType        string                           `json:"mediaType,omitempty"`
	Encoding         string                           `json:"encoding,omitempty"`
	Size             int64                            `json:"size"`
	Exists           bool                             `json:"exists"`
	Binary           bool                             `json:"binary"`
	Truncated        bool                             `json:"truncated"`
	Content          string                           `json:"content"`
}

// WorkspaceFileSearchResultResponse is one path search match.
type WorkspaceFileSearchResultResponse struct {
	Path            string                         `json:"path"`
	Status          sessionsvc.WorkspaceFileStatus `json:"status" enum:"unmodified,modified,added,deleted,renamed"`
	Size            int64                          `json:"size"`
	Binary          bool                           `json:"binary"`
	FileFingerprint string                         `json:"fileFingerprint"`
}

// WorkspaceFileSearchResponse is a bounded page of workspace path matches.
type WorkspaceFileSearchResponse struct {
	SessionID  domain.SessionID                    `json:"sessionId"`
	Query      string                              `json:"query"`
	Results    []WorkspaceFileSearchResultResponse `json:"results"`
	NextCursor string                              `json:"nextCursor,omitempty"`
	Truncated  bool                                `json:"truncated"`
}

// WorkspaceContentSearchHitResponse is the best matching line of one file.
type WorkspaceContentSearchHitResponse struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Text string `json:"text" description:"The line, with each match wrapped in U+0002 and U+0003."`
}

// WorkspaceContentSearchResponse lists files whose contents match, best first.
type WorkspaceContentSearchResponse struct {
	Results []WorkspaceContentSearchHitResponse `json:"results"`
}

// ConversationSearchHitResponse is one visible chat message that matches,
// with where to open it. SessionID is empty for a chat no session holds.
type ConversationSearchHitResponse struct {
	MessageID string `json:"messageId"`
	SessionID string `json:"sessionId"`
	ProjectID string `json:"projectId"`
	ReviewID  string `json:"reviewId,omitempty"`
	Title     string `json:"title"`
	Text      string `json:"text" description:"A passage of the message, with each match wrapped in U+0002 and U+0003."`
}

// ConversationSearchResponse lists matching chat messages, best first.
type ConversationSearchResponse struct {
	Results []ConversationSearchHitResponse `json:"results"`
}

// WorkspacePathResolutionResponse is the body of GET /api/v1/sessions/{sessionId}/workspace/resolve.
// Path is relative to the root named by Kind and empty when Kind is outside;
// the response never carries a local absolute path.
type WorkspacePathResolutionResponse struct {
	SessionID domain.SessionID             `json:"sessionId"`
	Kind      sessionsvc.WorkspacePathKind `json:"kind" enum:"workspace,artifact,memory,outside"`
	Path      string                       `json:"path"`
	RootID    string                       `json:"rootId,omitempty" description:"Opaque memory root identifier when kind is memory."`
}

// DesktopWorkspaceLocationResponse is returned only by the LAN-blocked desktop
// handoff route. Electron main consumes the absolute path and never exposes it
// through the preload bridge.
type DesktopWorkspaceLocationResponse struct {
	SessionID     domain.SessionID `json:"sessionId"`
	WorkspacePath string           `json:"workspacePath"`
}

// DesktopArtifactLocationResponse is returned only by the LAN-blocked desktop
// artifact route. Electron main consumes the absolute path and never exposes it
// through the preload bridge.
type DesktopArtifactLocationResponse struct {
	SessionID   domain.SessionID `json:"sessionId"`
	ArtifactDir string           `json:"artifactDir"`
}

// SessionPreviewResponse is the body of GET /api/v1/sessions/{sessionId}/preview.
type SessionPreviewResponse struct {
	SessionID  domain.SessionID `json:"sessionId"`
	PreviewURL string           `json:"previewUrl,omitempty"`
	Entry      string           `json:"entry,omitempty"`
	Source     string           `json:"source,omitempty" enum:"workspace,artifact" description:"Root containing the selected static entry; omitted for external app URLs."`
}

// RenameSessionRequest is the body of PATCH /api/v1/sessions/{sessionId}.
type RenameSessionRequest struct {
	DisplayName string `json:"displayName" minLength:"1" maxLength:"100"`
}

// SetSessionReviewerRequest sets the durable reviewer preference for a session.
// Empty clears the preference and falls back to project configuration.
type SetSessionReviewerRequest struct {
	Harness     domain.ReviewerHarness `json:"harness,omitempty" enum:"claude-code,codex,copilot,cursor,kilocode,opencode,opencode-v2,kiro,pi,agy,devin,droid,kimi,kimchi,muse,amp,aider,grok,crush,auggie,cline,autohand"`
	AgentConfig domain.AgentConfig     `json:"agentConfig,omitempty"`
}

// MarkSessionReadRequest either reads a session up to the reply the client
// showed, or marks its last reply unread again. Exactly one is set.
type MarkSessionReadRequest struct {
	UpTo   *time.Time `json:"upTo,omitempty"`
	Unread bool       `json:"unread,omitempty"`
}

func (m MarkSessionReadRequest) valid() bool {
	return (m.UpTo != nil) != m.Unread
}

// SetSessionAutoReviewRequest configures daemon-side review automation.
type SetSessionAutoReviewRequest struct {
	Enabled        bool `json:"enabled"`
	enabledPresent bool
}

// UnmarshalJSON distinguishes an omitted required boolean from an explicit
// false without making the generated API schema nullable.
func (r *SetSessionAutoReviewRequest) UnmarshalJSON(data []byte) error {
	var wire struct {
		Enabled *bool `json:"enabled"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	r.enabledPresent = wire.Enabled != nil
	if wire.Enabled != nil {
		r.Enabled = *wire.Enabled
	}
	return nil
}

// SetSessionPreviewRequest is the body of POST /api/v1/sessions/{sessionId}/preview.
// An empty url asks the daemon to autodetect a static entry point in the
// session workspace; a non-empty url is resolved as a workspace file when
// possible and otherwise retained as an external target.
type SetSessionPreviewRequest struct {
	URL                  string `json:"url,omitempty" description:"Preview target URL. When empty, the daemon autodetects a static entry point in the session workspace."`
	RequireWorkspaceFile bool   `json:"requireWorkspaceFile,omitempty" description:"Reject the target unless it resolves to an existing file in the session workspace."`
}

// StartPreviewServerRequest selects one named entry from .ao/launch.json. The
// name may be omitted when the file contains exactly one configuration.
type StartPreviewServerRequest struct {
	Configuration string `json:"configuration,omitempty" description:"Named preview configuration. Optional when exactly one configuration exists."`
}

// PreviewServerStatusResponse reports the deterministic server AO owns for one
// session. Logs are bounded to the latest lines and never contain global
// process or port discovery.
type PreviewServerStatusResponse struct {
	SessionID     domain.SessionID `json:"sessionId"`
	State         string           `json:"state" enum:"stopped,starting,ready,stopping,failed"`
	Configuration string           `json:"configuration,omitempty"`
	TargetKind    string           `json:"targetKind,omitempty" enum:"app,api"`
	URL           string           `json:"url,omitempty"`
	Port          int              `json:"port,omitempty"`
	StartedAt     time.Time        `json:"startedAt,omitempty"`
	Error         string           `json:"error,omitempty"`
	Logs          []string         `json:"logs"`
}

// BrowserStatusQuery selects the session whose logical browser is inspected.
type BrowserStatusQuery struct {
	SessionID domain.SessionID `query:"sessionId" description:"AO session identifier."`
}

// BrowserCapabilityHeader proves that the caller owns the target session.
type BrowserCapabilityHeader struct {
	Capability string `header:"X-AO-Browser-Capability" description:"Opaque browser capability injected into the owning AO worker."`
}

// PreviewCapabilityHeader lets a session-scoped user shell manage only its
// own preview server, without granting browser automation access.
type PreviewCapabilityHeader struct {
	Capability string `header:"X-AO-Preview-Capability" description:"Opaque preview-only capability injected into a session-scoped user shell."`
}

// BrowserStatusResponse reports whether the desktop-owned browser transport is
// ready. A connected runtime can create the session target while its panel is
// hidden; panel visibility is intentionally not part of this state.
type BrowserStatusResponse struct {
	SessionID   domain.SessionID `json:"sessionId"`
	Connected   bool             `json:"connected"`
	ConnectedAt time.Time        `json:"connectedAt,omitempty"`
	Transport   string           `json:"transport" enum:"electron-webcontents-debugger,chrome-extension"`
	// Target is the browser this session's commands go to: the AO Browser
	// panel or the user's own Chrome through the AO extension.
	Target string `json:"target" enum:"panel,chrome"`
	// Client and ClientVersion identify the connected Chrome extension.
	Client        string `json:"client,omitempty"`
	ClientVersion string `json:"clientVersion,omitempty"`
	// RunsOn names the Mac whose Browser panel runs this computer's steps.
	RunsOn string `json:"runsOn,omitempty"`
}

// BrowserChromeChannel is Chrome-mode registration for one Chrome channel.
type BrowserChromeChannel struct {
	Name         string `json:"name"`
	Available    bool   `json:"available"`
	Registered   bool   `json:"registered"`
	ManifestPath string `json:"manifestPath"`
}

// BrowserChromeStatusResponse describes Chrome mode: whether AO's native host
// is registered with Chrome, where the unpacked extension is, and whether the
// extension is connected right now.
type BrowserChromeStatusResponse struct {
	Enabled          bool                   `json:"enabled"`
	Connected        bool                   `json:"connected"`
	ExtensionID      string                 `json:"extensionId"`
	ExtensionPath    string                 `json:"extensionPath"`
	ExtensionBundled bool                   `json:"extensionBundled"`
	ExtensionVersion string                 `json:"extensionVersion,omitempty"`
	ClientVersion    string                 `json:"clientVersion,omitempty"`
	HostPath         string                 `json:"hostPath"`
	Channels         []BrowserChromeChannel `json:"channels"`
}

// BrowserCommandRequest is the stable daemon-facing command envelope. Action
// arguments remain action-specific JSON so new target-scoped operations do not
// require a new transport or Electron IPC surface.
type BrowserCommandRequest struct {
	SessionID domain.SessionID       `json:"sessionId"`
	Action    string                 `json:"action"`
	Args      map[string]interface{} `json:"args,omitempty"`
}

// BrowserCommandResponse returns a correlated result from the browser runtime.
type BrowserCommandResponse struct {
	RequestID string           `json:"requestId"`
	SessionID domain.SessionID `json:"sessionId"`
	Action    string           `json:"action"`
	Result    interface{}      `json:"result"`
}

// PutSessionOwnerRequest is the body of PUT /api/v1/sessions/{sessionId}/owner.
type PutSessionOwnerRequest struct {
	ID         string `json:"id" maxLength:"128" description:"Stable id of the bot that owns the session, such as an Orchestrator Cloud API key id."`
	Name       string `json:"name" maxLength:"200" description:"Name shown for the bot; cut to 60 characters."`
	WebhookURL string `json:"webhookUrl,omitempty" description:"Where events of the sessions this bot owns are also sent. https over remote access or with a token."`
	WebhookKey string `json:"webhookKey,omitempty" description:"Sent as a Bearer token with each event. Never returned."`
}

// SessionOwnerResponse is the body of PUT and DELETE /api/v1/sessions/{sessionId}/owner.
type SessionOwnerResponse struct {
	OK        bool             `json:"ok"`
	SessionID domain.SessionID `json:"sessionId"`
	OwnerName string           `json:"ownerName,omitempty"`
}

// SetSessionMergePolicyRequest is the body of PATCH /api/v1/sessions/{sessionId}/merge-policy.
type SetSessionMergePolicyRequest struct {
	TerminateOnPRMerge bool `json:"terminateOnPrMerge"`
}

// RenameSessionResponse is the body of PATCH /api/v1/sessions/{sessionId}.
type RenameSessionResponse struct {
	OK          bool             `json:"ok"`
	SessionID   domain.SessionID `json:"sessionId"`
	DisplayName string           `json:"displayName"`
}

// SetSessionMergePolicyResponse is the body of PATCH /api/v1/sessions/{sessionId}/merge-policy.
type SetSessionMergePolicyResponse struct {
	OK                 bool             `json:"ok"`
	SessionID          domain.SessionID `json:"sessionId"`
	TerminateOnPRMerge bool             `json:"terminateOnPrMerge"`
	Session            SessionView      `json:"session"`
}

// SetSessionAutoInjectReviewRequest is the body of PATCH /api/v1/sessions/{sessionId}/auto-inject-review.
type SetSessionAutoInjectReviewRequest struct {
	AutoInjectReview bool `json:"autoInjectReview"`
}

// SetSessionAutoInjectReviewResponse is the response from updating a session's automatic review-injection policy.
type SetSessionAutoInjectReviewResponse struct {
	OK               bool             `json:"ok"`
	SessionID        domain.SessionID `json:"sessionId"`
	AutoInjectReview bool             `json:"autoInjectReview"`
	Session          SessionView      `json:"session"`
}

// SetSessionAutoInjectCIRequest updates automatic CI and merge-conflict delivery for a session
// and every PR currently owned by it.
type SetSessionAutoInjectCIRequest struct {
	AutoInjectCI bool `json:"autoInjectCI"`
}

// SetSessionAutoFixRequest is the body of PATCH /api/v1/sessions/{sessionId}/auto-fix.
// Only the switches it names change, and they are saved together.
type SetSessionAutoFixRequest struct {
	AutoInjectCI        *bool `json:"autoInjectCI,omitempty" nullable:"false"`
	AutoInjectReview    *bool `json:"autoInjectReview,omitempty" nullable:"false"`
	AutoInjectConflicts *bool `json:"autoInjectConflicts,omitempty" nullable:"false"`
}

// SetSessionAutoFixResponse is the session with its saved automatic fixing switches.
type SetSessionAutoFixResponse struct {
	OK        bool             `json:"ok"`
	SessionID domain.SessionID `json:"sessionId"`
	Session   SessionView      `json:"session"`
}

// SetSessionAutoInjectCIResponse confirms the persisted session policy.
type SetSessionAutoInjectCIResponse struct {
	OK           bool             `json:"ok"`
	SessionID    domain.SessionID `json:"sessionId"`
	AutoInjectCI bool             `json:"autoInjectCI"`
	Session      SessionView      `json:"session"`
}

// RestoreSessionRequest is the optional body of POST
// /api/v1/sessions/{sessionId}/restore: a model and effort to relaunch on in
// place of the saved ones, for a session whose model hit its usage limit.
type RestoreSessionRequest struct {
	Model  string `json:"model,omitempty" description:"Model to restore on; empty keeps the saved one. Control characters are removed and surrounding whitespace trimmed, then a value over 256 bytes is refused with 400 RESTORE_PICK_TOO_LONG."`
	Effort string `json:"effort,omitempty" description:"Reasoning effort to restore on; empty keeps the saved one when the model offers it. Control characters are removed and surrounding whitespace trimmed, then a value over 256 bytes is refused with 400 RESTORE_PICK_TOO_LONG."`
}

// RestoreSessionResponse is the body of POST /api/v1/sessions/{sessionId}/restore.
type RestoreSessionResponse struct {
	OK          bool                       `json:"ok"`
	SessionID   domain.SessionID           `json:"sessionId"`
	RestoreMode sessionsvc.RestoreModeView `json:"restoreMode" enum:"native,saved_prompt,fresh"`
	Session     SessionView                `json:"session"`
}

// ExitAgentResponse is the body of POST /api/v1/sessions/{sessionId}/exit-agent.
type ExitAgentResponse struct {
	OK        bool             `json:"ok"`
	SessionID domain.SessionID `json:"sessionId"`
	Session   SessionView      `json:"session"`
}

// ResumeAgentResponse is the body of POST /api/v1/sessions/{sessionId}/resume-agent.
type ResumeAgentResponse struct {
	OK         bool                       `json:"ok"`
	SessionID  domain.SessionID           `json:"sessionId"`
	ResumeMode sessionsvc.RestoreModeView `json:"resumeMode" enum:"native,saved_prompt,fresh"`
	Session    SessionView                `json:"session"`
}

// StartSessionInterfaceTransitionRequest is the body of POST
// /api/v1/sessions/{sessionId}/interface-transition.
type StartSessionInterfaceTransitionRequest struct {
	TargetMode    domain.SessionMode                             `json:"targetMode" enum:"chat,tui"`
	Policy        domain.SessionInterfaceTransitionPolicy        `json:"policy" enum:"drain,interrupt"`
	HistoryPolicy domain.SessionInterfaceTransitionHistoryPolicy `json:"historyPolicy,omitempty" enum:"strict,provider_history"`
}

// SessionInterfaceTransitionView is the client-facing progress record. The
// provider-native conversation id is intentionally not exposed: clients need
// controller state, not an adapter implementation detail.
type SessionInterfaceTransitionView struct {
	ID            string                                         `json:"id"`
	SessionID     domain.SessionID                               `json:"sessionId"`
	SourceMode    domain.SessionMode                             `json:"sourceMode" enum:"chat,tui"`
	TargetMode    domain.SessionMode                             `json:"targetMode" enum:"chat,tui"`
	Policy        domain.SessionInterfaceTransitionPolicy        `json:"policy" enum:"drain,interrupt"`
	HistoryPolicy domain.SessionInterfaceTransitionHistoryPolicy `json:"historyPolicy" enum:"strict,provider_history"`
	Phase         domain.SessionInterfaceTransitionPhase         `json:"phase" enum:"requested,preflighting,draining,source_stopping,source_stopped,target_starting,activating,completed,failed,cancelled,recovery_required"`
	// SourceAccountID and TargetAccountID are set when the handoff moves the
	// agent to another provider account; the mode then stays the same.
	SourceAccountID      string     `json:"sourceAccountId,omitempty"`
	TargetAccountID      string     `json:"targetAccountId,omitempty"`
	ErrorCode            string     `json:"errorCode,omitempty"`
	ErrorDetail          string     `json:"errorDetail,omitempty"`
	CreatedAt            time.Time  `json:"createdAt"`
	UpdatedAt            time.Time  `json:"updatedAt"`
	CompletedAt          *time.Time `json:"completedAt,omitempty"`
	NoticeAcknowledgedAt *time.Time `json:"noticeAcknowledgedAt,omitempty"`
}

// SessionInterfaceTransitionStatusResponse is the body of GET
// /api/v1/sessions/{sessionId}/interface-transition.
type SessionInterfaceTransitionStatusResponse struct {
	Supported  bool                            `json:"supported"`
	TargetMode domain.SessionMode              `json:"targetMode" enum:"chat,tui"`
	ReasonCode string                          `json:"reasonCode,omitempty"`
	Reason     string                          `json:"reason,omitempty"`
	Transition *SessionInterfaceTransitionView `json:"transition,omitempty"`
}

// SavedTerminalQuery is the query of GET /api/v1/sessions/{sessionId}/saved-terminal.
type SavedTerminalQuery struct {
	Output bool `query:"output" description:"Include the terminal's output."`
}

// SavedTerminalResponse is the body of GET /api/v1/sessions/{sessionId}/saved-terminal.
type SavedTerminalResponse struct {
	MovedAt *time.Time `json:"movedAt,omitempty" description:"When the session left its terminal for Chat. Absent for one that never ran in a terminal."`
	Kept    bool       `json:"kept" description:"The terminal's output was kept as it closed."`
	Cols    int        `json:"cols,omitempty" description:"The width the output was drawn for, when known."`
	Rows    int        `json:"rows,omitempty"`
	Data    string     `json:"data,omitempty" description:"The terminal's output as it closed, base64. Only with output=true."`
}

// StartSessionInterfaceTransitionResponse acknowledges an asynchronous handoff.
type StartSessionInterfaceTransitionResponse struct {
	OK         bool                           `json:"ok"`
	SessionID  domain.SessionID               `json:"sessionId"`
	Transition SessionInterfaceTransitionView `json:"transition"`
	// ResumeTurnID is the usage-limited turn an account move that asked for
	// resumeUsageLimit resumes: name it when resuming.
	ResumeTurnID string `json:"resumeTurnId,omitempty"`
	// ResumeHarness is the agent that turn belongs to. Name it too: two agents
	// can share an account.
	ResumeHarness domain.AgentHarness `json:"resumeHarness,omitempty"`
}

// CancelSessionInterfaceTransitionResponse acknowledges cancellation.
type CancelSessionInterfaceTransitionResponse struct {
	OK        bool             `json:"ok"`
	SessionID domain.SessionID `json:"sessionId"`
}

// InterfaceTransitionNoticeAckResponse returns the retained transition with
// its durable notice acknowledgement.
type InterfaceTransitionNoticeAckResponse struct {
	OK         bool                           `json:"ok"`
	SessionID  domain.SessionID               `json:"sessionId"`
	Transition SessionInterfaceTransitionView `json:"transition"`
}

// KillSessionRequest is the optional body of POST /api/v1/sessions/{sessionId}/kill.
// DeleteArtifacts empties the session's artifact directory once it is
// terminated, and DeleteArtifactFiles deletes only the files it names. Only
// the archive dialog sets them; the CLI and the reaper never do.
type KillSessionRequest struct {
	DeleteArtifacts     bool              `json:"deleteArtifacts,omitempty"`
	DeleteArtifactFiles []ArtifactFileRef `json:"deleteArtifactFiles,omitempty" description:"Deletes only these artifact files, with their saved versions, once the session is archived, and keeps its other files. Each is a file of the session's artifactFiles, by its path, id and deleteToken, and a bundle goes only with every file in it named. If any named file is no longer at its path with that id and token, or a bundle holds a file not named, nothing is deleted and artifactsDeleted is false. Sent instead of deleteArtifacts when the session has artifactDeleteKeepsOtherFiles."`
	// CallerSessionID is supplied by `ao session kill` inside an AO session.
	// The session that spawned the killed one shows the termination in its
	// chat only when it is the caller.
	CallerSessionID domain.SessionID `json:"callerSessionId,omitempty"`
}

// ArtifactFileRef names one artifact file of a session by its path and its ID.
type ArtifactFileRef struct {
	Path        string `json:"path"`
	ID          string `json:"id"`
	DeleteToken string `json:"deleteToken"`
}

// KillSessionResponse is the body of POST /api/v1/sessions/{sessionId}/kill.
type KillSessionResponse struct {
	OK               bool             `json:"ok"`
	SessionID        domain.SessionID `json:"sessionId"`
	Freed            bool             `json:"freed,omitempty"`
	CleanupPending   bool             `json:"cleanupPending,omitempty"`
	ArtifactsDeleted bool             `json:"artifactsDeleted,omitempty"`
	KeptArtifactIDs  []string         `json:"keptArtifactIds,omitempty" description:"IDs of artifacts named in deleteArtifactFiles that were kept, though artifactsDeleted is true, because another file was registered at their path during the delete."`
}

// RollbackSessionResponse is the body of POST /api/v1/sessions/{sessionId}/rollback.
// Exactly one of Deleted/Killed is true on a successful rollback; both are
// false when the session was already absent or already terminated (benign).
type RollbackSessionResponse struct {
	OK        bool             `json:"ok"`
	SessionID domain.SessionID `json:"sessionId"`
	Deleted   bool             `json:"deleted,omitempty"`
	Killed    bool             `json:"killed,omitempty"`
}

// DeleteSessionQuery is the query string accepted by DELETE /api/v1/sessions/{sessionId}.
type DeleteSessionQuery struct {
	Cleanup       bool `query:"cleanup,omitempty" description:"When true, a worktree that is still on disk is cleaned up first, the way session cleanup does it; a dirty or locked worktree is never forced and refuses the delete."`
	KeepArtifacts bool `query:"keepArtifacts,omitempty" description:"When true, the session's artifact files are kept, view only, and listed by GET /api/v1/kept-artifacts until they are deleted one by one. Otherwise they are deleted with the session."`
}

// ListKeptArtifactsResponse is the body of GET /api/v1/kept-artifacts.
type ListKeptArtifactsResponse struct {
	Sets []KeptArtifactsView `json:"sets"`
}

// KeptArtifactsView is one set of artifacts no session or project lists: a
// session deleted with its artifacts kept, or a session in a removed project.
// Its files are view only; DELETE /api/v1/sessions/{sessionId}/artifact-files
// deletes one.
type KeptArtifactsView struct {
	SessionID domain.SessionID `json:"sessionId"`
	// ProjectID is the session's project; absent when it has none any more.
	ProjectID domain.ProjectID `json:"projectId,omitempty"`
	Title     string           `json:"title"`
	// SessionDeleted is set when the session itself was deleted; otherwise
	// its project was removed.
	SessionDeleted bool                  `json:"sessionDeleted"`
	At             time.Time             `json:"at" description:"When the session was deleted, or last updated."`
	ArtifactFiles  []SessionArtifactView `json:"artifactFiles"`
}

// DeleteSessionResponse is the body of DELETE /api/v1/sessions/{sessionId}.
type DeleteSessionResponse struct {
	OK        bool             `json:"ok"`
	SessionID domain.SessionID `json:"sessionId"`
}

// CleanupSkippedSession is one terminal session whose workspace cleanup
// preserved rather than reclaimed (a dirty worktree is never force-deleted),
// with a stable code to branch on and the user-facing reason. The enum mirrors
// domain.CleanupSkipCodes.
type CleanupSkippedSession struct {
	SessionID domain.SessionID `json:"sessionId"`
	Code      string           `json:"code" enum:"dirty,locked_worktree,missing_repo,archived_project_unresolvable,permission_error,cleanup_script_failed,worktree_busy,in_use_by_live_session,shell_terminal_open,cleanup_running,attachment_preservation_failed,outside_managed_root,teardown_failed"`
	Reason    string           `json:"reason"`
}

// CleanupSessionsResponse is the body of POST /api/v1/sessions/cleanup.
type CleanupSessionsResponse struct {
	OK bool `json:"ok"`
	// Cleaned lists sessions whose workspace was present and has been released.
	Cleaned []domain.SessionID `json:"cleaned"`
	// AlreadyGone lists sessions whose workspace directory was already missing,
	// so teardown completed without reclaiming anything.
	AlreadyGone []domain.SessionID      `json:"alreadyGone"`
	Skipped     []CleanupSkippedSession `json:"skipped"`
}

// MessageSenderHost is a sender on another machine (ao send --host), as cooperative attribution like senderSessionId.
type MessageSenderHost struct {
	HostID    string `json:"hostId" minLength:"1" maxLength:"128"`
	SessionID string `json:"sessionId" minLength:"1" maxLength:"128"`
	ProjectID string `json:"projectId,omitempty" maxLength:"128"`
}

// SendSessionMessageRequest is the body of POST /api/v1/sessions/{sessionId}/send.
type SendSessionMessageRequest struct {
	ClientMessageID string `json:"clientMessageId,omitempty" maxLength:"128"`
	// SenderSessionID is cooperative loopback attribution, not authentication.
	SenderSessionID string             `json:"senderSessionId,omitempty"`
	SenderName      string             `json:"senderName,omitempty" maxLength:"60"`
	Message         string             `json:"message" minLength:"1" maxLength:"4096"`
	SenderHost      *MessageSenderHost `json:"senderHost,omitempty"`
	// UserAuthored marks content written directly by the user but delivered via
	// AO's automation relay, such as inline document feedback.
	UserAuthored bool `json:"userAuthored,omitempty"`
	// Attachment is an optional inline image (e.g. a browser-annotation
	// snapshot) delivered alongside the message. The daemon writes it into the
	// session worktree and appends a path reference to the message.
	Attachment *AttachmentInput `json:"attachment,omitempty"`
}

// SendSessionMessageResponse is the body of POST /api/v1/sessions/{sessionId}/send.
type SendSessionMessageResponse struct {
	OK        bool             `json:"ok"`
	SessionID domain.SessionID `json:"sessionId"`
	URL       string           `json:"url,omitempty" description:"Web address that opens this session in the Orchestrator app on a computer or phone, or offers to install it."`
	Message   string           `json:"message"`
	// Delivery is what the daemon knew about the message when it answered. It is
	// omitted by older daemons; a client treats that as accepted.
	Delivery string `json:"delivery,omitempty" enum:"seen_active,dispatched,queued,accepted" description:"What the daemon knew when it answered: seen_active, a terminal agent was seen taking the message up; dispatched, a Chat turn was started with it, which the provider can still refuse; queued, it is held behind the running turn, a sleeping session, or an interface handoff, and its delivery is not confirmed; accepted, it was written or recorded with no signal that the agent took it up. None of these means the agent acted on it."`
}

// DelegateTaskRequest is the body of POST /api/v1/orchestrators/delegate.
// An omitted agent tells the orchestrator to use the project's worker default.
type DelegateTaskRequest struct {
	ClientRequestID string           `json:"clientRequestId,omitempty" maxLength:"128"`
	ProjectID       domain.ProjectID `json:"projectId"`
	Brief           string           `json:"brief" maxLength:"102400"`
	Branch          string           `json:"branch,omitempty" maxLength:"255"`
	// BaseBranch starts the worker from this branch instead of the project's
	// default, to stack its work on another pull request.
	BaseBranch string              `json:"baseBranch,omitempty" maxLength:"255"`
	Agent      domain.AgentHarness `json:"agent,omitempty" enum:"claude-code,codex,aider,opencode,opencode-v2,grok,droid,amp,agy,crush,cursor,qwen,gemini,copilot,goose,auggie,continue,devin,cline,kimi,muse,kiro,kilocode,vibe,pi,kimchi,omp,fx,prime-agent,autohand,unreal-agent,codewhale,mimo-code,minimax-code,deepseek-harness,openhands,command-code,mastra-code,docker-agent,memcode,hermes,stakpak,open-interpreter,tau,perplexity,freebuff,fake"`
	Model      string              `json:"model,omitempty" maxLength:"256"`
	// Effort is an explicit, provider-advertised model tuning override. Nil
	// inherits the project default; an empty string selects the provider default.
	Effort *string `json:"effort,omitempty" maxLength:"64"`
	// ApprovalMode is an optional per-session override. The UI uses the explicit
	// bypass value only after the user accepts an approval-less Chat fallback.
	ApprovalMode domain.PermissionMode `json:"approvalMode,omitempty" enum:"default,accept-edits,auto,bypass-permissions"`
	// Mode is omitted for the daemon-owned default. The UI sends tui only when
	// the user explicitly accepts the fallback after Chat preflight fails.
	Mode domain.SessionMode `json:"mode,omitempty" enum:"tui,chat"`
	// AccountID is the subscription account the worker starts on. Empty uses
	// the provider's default account.
	AccountID string `json:"accountId,omitempty" maxLength:"128"`
	// FastMode and AutoCompactWindow are a Chat session's starting Fast mode
	// and auto-compaction, saved with its new conversation. A terminal session
	// ignores them.
	FastMode          bool   `json:"fastMode,omitempty"`
	AutoCompactWindow string `json:"autoCompactWindow,omitempty" enum:"200k,500k,1m,off"`
	// Attachments are files pasted, dropped, or picked into the delegated task
	// brief. Each carries bytes as standard base64 (no data: URL prefix). The
	// daemon writes them into the spawned worker worktree and appends path
	// references to the worker prompt.
	Attachments []AttachmentInput `json:"attachments,omitempty"`
	// TaskPreparation is the opaque worktree token returned while the New Task
	// dialog is open. Missing or expired tokens fall back to normal creation.
	TaskPreparation string `json:"taskPreparation,omitempty"`
	// Folder files the worker in one of the project's sidebar folders as it is
	// created, by id or name. A name the project does not have makes the folder.
	Folder string `json:"folder,omitempty" maxLength:"80"`
}

// SetTaskAgentRequest is the body of PUT /api/v1/task-preparations/{token}/agent:
// the new-chat page's current selection, with the same meaning as in
// DelegateTaskRequest.
type SetTaskAgentRequest struct {
	Agent             domain.AgentHarness   `json:"agent,omitempty"`
	Model             string                `json:"model,omitempty" maxLength:"256"`
	Effort            *string               `json:"effort,omitempty" maxLength:"64"`
	ApprovalMode      domain.PermissionMode `json:"approvalMode,omitempty" enum:"default,accept-edits,auto,bypass-permissions"`
	Mode              domain.SessionMode    `json:"mode,omitempty" enum:"tui,chat"`
	AccountID         string                `json:"accountId,omitempty" maxLength:"128"`
	FastMode          bool                  `json:"fastMode,omitempty"`
	AutoCompactWindow string                `json:"autoCompactWindow,omitempty" enum:"200k,500k,1m,off"`
}

// PrepareTaskResponse returns the opaque token for a speculative task workspace.
type PrepareTaskResponse struct {
	OK              bool   `json:"ok"`
	TaskPreparation string `json:"taskPreparation,omitempty"`
}

// DelegateTaskResponse confirms which worker was spawned and, when available,
// which orchestrator received the follow-up title request.
type DelegateTaskResponse struct {
	OK             bool             `json:"ok"`
	WorkerID       domain.SessionID `json:"workerId"`
	OrchestratorID domain.SessionID `json:"orchestratorId,omitempty"`
	Session        *SessionView     `json:"session,omitempty"`
}

// SessionPRFacts is the pull-request read shape returned under session PR routes.
type SessionPRFacts struct {
	URL            string                `json:"url"`
	Number         int                   `json:"number"`
	State          string                `json:"state" enum:"draft,open,merged,closed"`
	CI             domain.CIState        `json:"ci" enum:"unknown,pending,passing,failing"`
	Review         domain.ReviewDecision `json:"review" enum:"none,approved,changes_requested,review_required"`
	Mergeability   domain.Mergeability   `json:"mergeability" enum:"unknown,mergeable,conflicting,blocked,unstable"`
	ReviewComments bool                  `json:"reviewComments"`
	UpdatedAt      time.Time             `json:"updatedAt"`
	// StackParent is the number of the open PR whose branch this PR targets.
	// Absent when the PR's base branch has no open PR in a live session, e.g.
	// the default branch.
	StackParent int `json:"stackParent,omitempty"`
	// Title, the diff totals and the check counts let a client draw a PR's row
	// from the session list alone. Each is absent until the provider reported it.
	Title        string `json:"title,omitempty"`
	Additions    int    `json:"additions,omitempty"`
	Deletions    int    `json:"deletions,omitempty"`
	ChangedFiles int    `json:"changedFiles,omitempty"`
	// Checks counts an open PR's head-commit checks by where they stand.
	Checks *SessionPRCheckCounts `json:"checks,omitempty"`
}

// SessionPRCheckCounts is how many of a PR's checks stand where; running
// includes queued ones.
type SessionPRCheckCounts struct {
	Passed    int `json:"passed"`
	Failed    int `json:"failed"`
	Running   int `json:"running"`
	Skipped   int `json:"skipped"`
	Cancelled int `json:"cancelled"`
}

// SessionPRSummary is the concise desktop SCM read model returned by GET
// /sessions/{sessionId}/pr. It intentionally omits CI log tails and review
// comment bodies.
type SessionPRSummary struct {
	URL              string                       `json:"url"`
	HTMLURL          string                       `json:"htmlUrl,omitempty"`
	Number           int                          `json:"number"`
	Title            string                       `json:"title"`
	State            domain.PRState               `json:"state" enum:"draft,open,merged,closed"`
	Provider         string                       `json:"provider" enum:"github,gitlab"`
	Repo             string                       `json:"repo"`
	Author           string                       `json:"author"`
	AuthorAvatarURL  string                       `json:"authorAvatarUrl,omitempty"`
	SourceBranch     string                       `json:"sourceBranch"`
	TargetBranch     string                       `json:"targetBranch"`
	HeadSHA          string                       `json:"headSha"`
	Additions        int                          `json:"additions"`
	Deletions        int                          `json:"deletions"`
	ChangedFiles     int                          `json:"changedFiles"`
	CI               SessionPRCISummary           `json:"ci"`
	Review           SessionPRReviewSummary       `json:"review"`
	Mergeability     SessionPRMergeabilitySummary `json:"mergeability"`
	StateChangedAt   *time.Time                   `json:"stateChangedAt,omitempty"`
	CreatedAt        *time.Time                   `json:"createdAt,omitempty"`
	UpdatedAt        time.Time                    `json:"updatedAt"`
	ObservedAt       time.Time                    `json:"observedAt,omitempty"`
	CIObservedAt     time.Time                    `json:"ciObservedAt,omitempty"`
	ReviewObservedAt time.Time                    `json:"reviewObservedAt,omitempty"`

	// MergeQueueRequired says the PR's base branch merges through a merge
	// queue, so Merge adds the PR to the queue. MergeQueue is its place there,
	// absent while it isn't queued.
	MergeQueueRequired bool                      `json:"mergeQueueRequired,omitempty"`
	MergeQueue         *SessionPRMergeQueueEntry `json:"mergeQueue,omitempty"`

	// Description is the PR body as markdown. It is untrusted provider content
	// and must be sanitized when rendered.
	Description          string `json:"description,omitempty"`
	DescriptionTruncated bool   `json:"descriptionTruncated,omitempty"`
	// Labels, RequestedReviewers and Commits are empty until DetailsObservedAt
	// is present, and empty afterwards only when the PR has none.
	Labels             []SessionPRLabel             `json:"labels"`
	RequestedReviewers []SessionPRRequestedReviewer `json:"requestedReviewers"`
	// Commits are the newest commits, oldest first; CommitCount is the total.
	Commits           []SessionPRCommit `json:"commits"`
	CommitCount       int               `json:"commitCount"`
	DetailsObservedAt *time.Time        `json:"detailsObservedAt,omitempty"`
	// Threads are the stored review threads with their comments, threads and
	// comments oldest first. Bodies are untrusted provider markdown.
	Threads []SessionPRThread `json:"threads,omitempty"`
	// Conversation is the newest top-level conversation comments, oldest
	// first; empty until DetailsObservedAt is present.
	Conversation []SessionPRComment `json:"conversation,omitempty"`
}

// SessionPRThread is one review thread on a session PR.
type SessionPRThread struct {
	ID       string             `json:"id"`
	Path     string             `json:"path,omitempty"`
	Line     int                `json:"line,omitempty"`
	Side     string             `json:"side,omitempty" description:"LEFT when line counts in the old file (a comment on a deleted line); otherwise it counts in the new one."`
	Resolved bool               `json:"resolved"`
	Comments []SessionPRComment `json:"comments"`
}

// SessionPRComment is one review-thread or conversation comment on a session PR.
type SessionPRComment struct {
	ID        string     `json:"id"`
	Author    string     `json:"author"`
	IsBot     bool       `json:"isBot"`
	Body      string     `json:"body"`
	URL       string     `json:"url,omitempty"`
	CreatedAt *time.Time `json:"createdAt,omitempty"`
}

// SessionPRLabel is one label on a session PR.
type SessionPRLabel struct {
	Name  string `json:"name"`
	Color string `json:"color,omitempty"`
}

// SessionPRRequestedReviewer is a user or team whose review is requested.
type SessionPRRequestedReviewer struct {
	Login     string `json:"login"`
	AvatarURL string `json:"avatarUrl,omitempty"`
	IsTeam    bool   `json:"isTeam,omitempty"`
}

// SessionPRCommit is one commit on a session PR's branch.
type SessionPRCommit struct {
	SHA         string     `json:"sha"`
	Headline    string     `json:"headline"`
	Author      string     `json:"author,omitempty"`
	CommittedAt *time.Time `json:"committedAt,omitempty"`
}

// SessionPRCISummary is the CI status block for a session PR summary.
type SessionPRCISummary struct {
	State         domain.CIState          `json:"state" enum:"unknown,pending,passing,failing"`
	FailingChecks []SessionPRFailingCheck `json:"failingChecks"`
	// Checks lists every check on the head commit, failing first.
	Checks       []SessionPRCheck `json:"checks"`
	AutoInjectCI bool             `json:"autoInjectCI"`
}

// SessionPRCheck is one CI check on a session PR's head commit.
type SessionPRCheck struct {
	Name   string               `json:"name"`
	Status domain.PRCheckStatus `json:"status" enum:"unknown,queued,in_progress,passed,failed,skipped,cancelled"`
	URL    string               `json:"url,omitempty"`
}

// SessionPRFailingCheck is one failed or cancelled CI check for a PR.
type SessionPRFailingCheck struct {
	Name       string               `json:"name"`
	Status     domain.PRCheckStatus `json:"status" enum:"failed,cancelled"`
	Conclusion string               `json:"conclusion"`
	URL        string               `json:"url,omitempty"`
}

// SessionPRReviewSummary is the review state block for a session PR summary.
type SessionPRReviewSummary struct {
	Decision                   domain.ReviewDecision         `json:"decision" enum:"none,approved,changes_requested,review_required"`
	HasUnresolvedHumanComments bool                          `json:"hasUnresolvedHumanComments"`
	UnresolvedThreadCount      *int                          `json:"unresolvedThreadCount,omitempty"`
	UnresolvedBy               []SessionPRUnresolvedReviewer `json:"unresolvedBy"`
	ResolvedBy                 []SessionPRUnresolvedReviewer `json:"resolvedBy,omitempty"`
	Reviews                    []SessionPRReviewEntry        `json:"reviews,omitempty"`
}

// SessionPRReviewEntry is one submitted provider review summary: a reviewer's
// decisive verdict and the summary body they submitted with it.
type SessionPRReviewEntry struct {
	ReviewerID       string                `json:"reviewerId"`
	Verdict          domain.ReviewDecision `json:"verdict" enum:"none,approved,changes_requested,review_required"`
	Body             string                `json:"body,omitempty"`
	ReviewURL        string                `json:"reviewUrl,omitempty"`
	SubmittedAt      time.Time             `json:"submittedAt"`
	IsBot            bool                  `json:"isBot,omitempty"`
	AutoInjectReview bool                  `json:"autoInjectReview"`
}

// SessionPRUnresolvedReviewer groups review comments by reviewer.
type SessionPRUnresolvedReviewer struct {
	ReviewerID string                       `json:"reviewerId"`
	Count      int                          `json:"count"`
	Links      []SessionPRReviewCommentLink `json:"links"`
	ReviewURL  string                       `json:"reviewUrl,omitempty"`
	IsBot      bool                         `json:"isBot,omitempty"`
}

// SessionPRReviewCommentLink points to one review comment.
type SessionPRReviewCommentLink struct {
	URL              string `json:"url,omitempty"`
	ReviewID         string `json:"reviewId,omitempty"`
	File             string `json:"file,omitempty"`
	Line             int    `json:"line,omitempty"`
	Body             string `json:"body,omitempty"`
	AutoInjectReview bool   `json:"autoInjectReview"`
}

// SessionPRMergeabilitySummary is the mergeability block for a session PR summary.
type SessionPRMergeabilitySummary struct {
	State         domain.Mergeability     `json:"state" enum:"unknown,mergeable,conflicting,blocked,unstable"`
	Reasons       []string                `json:"reasons"`
	PRURL         string                  `json:"prUrl"`
	ConflictFiles []SessionPRConflictFile `json:"conflictFiles,omitempty"`
}

// SessionPRConflictFile is one file involved in a PR merge conflict.
type SessionPRConflictFile struct {
	Path string `json:"path"`
	URL  string `json:"url,omitempty"`
}

// SessionPRReference is a worker-reported PR/MR without SCM tracking authority.
type SessionPRReference struct {
	URL      string `json:"url"`
	Provider string `json:"provider" enum:"github,gitlab"`
	Host     string `json:"host"`
	Repo     string `json:"repo"`
	Number   int    `json:"number"`
}

// ListSessionPRsResponse is the body of GET /sessions/{sessionId}/pr.
type ListSessionPRsResponse struct {
	SessionID domain.SessionID     `json:"sessionId"`
	PRs       []SessionPRSummary   `json:"prs"`
	LinkedPRs []SessionPRReference `json:"linkedPrs"`
}

// SessionPRMergeQueueEntry is a pull request's place in its base branch's merge
// queue. Position counts from 1 at the front; EstimatedSecondsToMerge is the
// provider's estimate, absent when it gives none.
type SessionPRMergeQueueEntry struct {
	State                   string     `json:"state" enum:"queued,awaiting_checks,mergeable,unmergeable,locked"`
	Position                int        `json:"position"`
	EstimatedSecondsToMerge int        `json:"estimatedSecondsToMerge,omitempty"`
	EnqueuedAt              *time.Time `json:"enqueuedAt,omitempty"`
}

func newSessionPRMergeQueueEntry(in *contract.PullRequestMergeQueueEntry) *SessionPRMergeQueueEntry {
	if in == nil {
		return nil
	}
	return &SessionPRMergeQueueEntry{
		State:                   in.State,
		Position:                in.Position,
		EstimatedSecondsToMerge: in.EstimatedSecondsToMerge,
		EnqueuedAt:              optionalTime(in.EnqueuedAt),
	}
}

func newSessionPRMergeQueueEntryFromDomain(in *domain.MergeQueueEntry) *SessionPRMergeQueueEntry {
	if in == nil {
		return nil
	}
	return &SessionPRMergeQueueEntry{
		State:                   string(in.State),
		Position:                in.Position,
		EstimatedSecondsToMerge: in.EstimatedSecondsToMerge,
		EnqueuedAt:              optionalTime(in.EnqueuedAt),
	}
}

// NewSessionPRSummary maps the service PR summary model to its HTTP DTO.
func NewSessionPRSummary(in sessionsvc.PRSummary) SessionPRSummary {
	return SessionPRSummary{
		URL:              in.URL,
		HTMLURL:          in.HTMLURL,
		Number:           in.Number,
		Title:            in.Title,
		State:            in.State,
		Provider:         in.Provider,
		Repo:             in.Repo,
		Author:           in.Author,
		AuthorAvatarURL:  in.AuthorAvatarURL,
		SourceBranch:     in.SourceBranch,
		TargetBranch:     in.TargetBranch,
		HeadSHA:          in.HeadSHA,
		Additions:        in.Additions,
		Deletions:        in.Deletions,
		ChangedFiles:     in.ChangedFiles,
		CI:               newSessionPRCISummary(in.CI),
		Review:           newSessionPRReviewSummary(in.Review),
		Mergeability:     newSessionPRMergeabilitySummary(in.Mergeability),
		StateChangedAt:   optionalTime(in.StateChangedAt),
		CreatedAt:        optionalTime(in.CreatedAt),
		UpdatedAt:        in.UpdatedAt,
		ObservedAt:       in.ObservedAt,
		CIObservedAt:     in.CIObservedAt,
		ReviewObservedAt: in.ReviewObservedAt,

		MergeQueueRequired: in.MergeQueueRequired,
		MergeQueue:         newSessionPRMergeQueueEntry(in.MergeQueue),

		Description:          in.Description,
		DescriptionTruncated: in.DescriptionTruncated,
		Labels:               newSessionPRLabels(in.Labels),
		RequestedReviewers:   newSessionPRRequestedReviewers(in.RequestedReviewers),
		Commits:              newSessionPRCommits(in.Commits),
		CommitCount:          in.CommitCount,
		DetailsObservedAt:    optionalTime(in.DetailsObservedAt),
		Threads:              newSessionPRThreads(in.Threads),
		Conversation:         newSessionPRComments(in.Conversation),
	}
}

func newSessionPRThreads(in []contract.PullRequestThread) []SessionPRThread {
	if len(in) == 0 {
		return nil
	}
	out := make([]SessionPRThread, 0, len(in))
	for _, th := range in {
		comments := newSessionPRComments(th.Comments)
		if comments == nil {
			comments = []SessionPRComment{}
		}
		out = append(out, SessionPRThread{ID: th.ID, Path: th.Path, Line: th.Line, Side: th.Side, Resolved: th.Resolved, Comments: comments})
	}
	return out
}

func newSessionPRComments(in []contract.PullRequestCommentEntry) []SessionPRComment {
	if len(in) == 0 {
		return nil
	}
	out := make([]SessionPRComment, 0, len(in))
	for _, c := range in {
		out = append(out, SessionPRComment{ID: c.ID, Author: c.Author, IsBot: c.IsBot, Body: c.Body, URL: c.URL, CreatedAt: optionalTime(c.CreatedAt)})
	}
	return out
}

func newSessionPRLabels(in []contract.PullRequestLabel) []SessionPRLabel {
	out := make([]SessionPRLabel, 0, len(in))
	for _, label := range in {
		out = append(out, SessionPRLabel{Name: label.Name, Color: label.Color})
	}
	return out
}

func newSessionPRRequestedReviewers(in []contract.PullRequestRequestedReviewer) []SessionPRRequestedReviewer {
	out := make([]SessionPRRequestedReviewer, 0, len(in))
	for _, reviewer := range in {
		out = append(out, SessionPRRequestedReviewer{Login: reviewer.Login, AvatarURL: reviewer.AvatarURL, IsTeam: reviewer.IsTeam})
	}
	return out
}

func newSessionPRCommits(in []contract.PullRequestCommit) []SessionPRCommit {
	out := make([]SessionPRCommit, 0, len(in))
	for _, commit := range in {
		out = append(out, SessionPRCommit{SHA: commit.SHA, Headline: commit.Headline, Author: commit.Author, CommittedAt: optionalTime(commit.CommittedAt)})
	}
	return out
}

func optionalTime(value time.Time) *time.Time {
	if value.IsZero() {
		return nil
	}
	return &value
}

func newSessionPRCISummary(in sessionsvc.PRCISummary) SessionPRCISummary {
	checks := make([]SessionPRFailingCheck, 0, len(in.FailingChecks))
	for _, ch := range in.FailingChecks {
		checks = append(checks, SessionPRFailingCheck{Name: ch.Name, Status: ch.Status, Conclusion: ch.Conclusion, URL: ch.URL})
	}
	all := make([]SessionPRCheck, 0, len(in.Checks))
	for _, ch := range in.Checks {
		all = append(all, SessionPRCheck{Name: ch.Name, Status: ch.Status, URL: ch.URL})
	}
	return SessionPRCISummary{State: in.State, FailingChecks: checks, Checks: all, AutoInjectCI: in.AutoInjectCI}
}

func newSessionPRReviewSummary(in sessionsvc.PRReviewSummary) SessionPRReviewSummary {
	reviewers := newSessionPRCommentReviewers(in.UnresolvedBy)
	resolvedReviewers := newSessionPRCommentReviewers(in.ResolvedBy)
	entries := make([]SessionPRReviewEntry, 0, len(in.Reviews))
	for _, review := range in.Reviews {
		entries = append(entries, SessionPRReviewEntry{
			ReviewerID:       review.Reviewer,
			Verdict:          review.Verdict,
			Body:             review.Body,
			ReviewURL:        review.URL,
			SubmittedAt:      review.SubmittedAt,
			IsBot:            review.IsBot,
			AutoInjectReview: review.AutoInjectReview,
		})
	}
	return SessionPRReviewSummary{
		Decision:                   in.Decision,
		HasUnresolvedHumanComments: in.HasUnresolvedHumanComments,
		UnresolvedThreadCount:      in.UnresolvedThreadCount,
		UnresolvedBy:               reviewers,
		ResolvedBy:                 resolvedReviewers,
		Reviews:                    entries,
	}
}

func newSessionPRCommentReviewers(in []sessionsvc.PRUnresolvedReviewer) []SessionPRUnresolvedReviewer {
	reviewers := make([]SessionPRUnresolvedReviewer, 0, len(in))
	for _, reviewer := range in {
		links := make([]SessionPRReviewCommentLink, 0, len(reviewer.Links))
		for _, link := range reviewer.Links {
			links = append(links, SessionPRReviewCommentLink{URL: link.URL, ReviewID: link.ReviewID, File: link.File, Line: link.Line, Body: link.Body, AutoInjectReview: link.AutoInjectReview})
		}
		reviewers = append(reviewers, SessionPRUnresolvedReviewer{ReviewerID: reviewer.ReviewerID, Count: reviewer.Count, Links: links, ReviewURL: reviewer.ReviewURL, IsBot: reviewer.IsBot})
	}
	return reviewers
}

func newSessionPRMergeabilitySummary(in sessionsvc.PRMergeabilitySummary) SessionPRMergeabilitySummary {
	files := make([]SessionPRConflictFile, 0, len(in.ConflictFiles))
	for _, file := range in.ConflictFiles {
		files = append(files, SessionPRConflictFile{Path: file.Path, URL: file.URL})
	}
	// No reasons is an empty array, never null: clients read it as a list.
	reasons := append([]string{}, in.Reasons...)
	return SessionPRMergeabilitySummary{State: in.State, Reasons: reasons, PRURL: in.PRURL, ConflictFiles: files}
}

// ClaimPRRequest is the body of POST /sessions/{sessionId}/pr/claim.
type ClaimPRRequest struct {
	PR            string `json:"pr" minLength:"1"`
	AllowTakeover *bool  `json:"allowTakeover,omitempty"`
}

// ClaimPRResponse is the body of POST /sessions/{sessionId}/pr/claim.
type ClaimPRResponse struct {
	OK            bool               `json:"ok"`
	SessionID     domain.SessionID   `json:"sessionId"`
	PRs           []SessionPRFacts   `json:"prs"`
	BranchChanged bool               `json:"branchChanged"`
	TakenOverFrom []domain.SessionID `json:"takenOverFrom"`
}

// CreatePRSubscriptionRequest is the body of POST /sessions/{sessionId}/pr/subscriptions.
type CreatePRSubscriptionRequest struct {
	PR      string   `json:"pr,omitempty"`
	Events  []string `json:"events" minItems:"1"`
	Note    string   `json:"note,omitempty"`
	HeadSHA string   `json:"headSha,omitempty"`
}

// PRSubscriptionDTO is one PR event subscription owned by a worker session.
type PRSubscriptionDTO struct {
	ID           string           `json:"id"`
	SessionID    domain.SessionID `json:"sessionId"`
	PRURL        string           `json:"prUrl"`
	PRNumber     int              `json:"prNumber"`
	Events       []string         `json:"events"`
	Note         string           `json:"note,omitempty"`
	HeadSHA      string           `json:"headSha,omitempty"`
	Status       string           `json:"status" enum:"active,pending,fired,canceled"`
	FiredEvent   string           `json:"firedEvent,omitempty"`
	FiredSummary string           `json:"firedSummary,omitempty"`
	CreatedAt    time.Time        `json:"createdAt"`
	ClosedAt     *time.Time       `json:"closedAt,omitempty"`
}

// PRSubscriptionCurrentState reports the PR's latest observed state when a subscription is created.
type PRSubscriptionCurrentState struct {
	CI           string `json:"ci"`
	Review       string `json:"review"`
	Mergeability string `json:"mergeability"`
	HeadSHA      string `json:"headSha,omitempty"`
}

// CreatePRSubscriptionResponse is the body of POST /sessions/{sessionId}/pr/subscriptions.
type CreatePRSubscriptionResponse struct {
	Subscription PRSubscriptionDTO          `json:"subscription"`
	CurrentState PRSubscriptionCurrentState `json:"currentState"`
	Next         string                     `json:"next"`
}

// ListPRSubscriptionsResponse is the body of GET /sessions/{sessionId}/pr/subscriptions.
type ListPRSubscriptionsResponse struct {
	Subscriptions []PRSubscriptionDTO `json:"subscriptions"`
}

// CancelPRSubscriptionResponse is the body of DELETE /sessions/{sessionId}/pr/subscriptions/{subscriptionId}.
type CancelPRSubscriptionResponse struct {
	Subscription PRSubscriptionDTO `json:"subscription"`
}

// SetActivityRequest is the body of POST /api/v1/sessions/{sessionId}/activity.
// Event/ToolName/ToolUseID are optional correlation facts: which AO hook
// sub-command produced the state and, for tool-use hooks, which tool call it
// concerns. Lifecycle uses them to clear a stale blocked state only when the
// specific approved tool finishes. Absent on old CLIs and on adapters whose
// payloads carry no tool identity — the signal then keeps its plain
// state-only semantics.
// AgentSessionID may arrive without State on metadata-only SessionStart hooks.
type SetActivityRequest struct {
	ObservedAt                   time.Time                           `json:"observedAt,omitempty" description:"Time the local hook process observed the event, before delivery to the daemon."`
	State                        string                              `json:"state,omitempty" enum:"active,idle,waiting_input,blocked,exited" description:"Agent activity state reported by an agent hook. Optional for metadata-only hooks."`
	Event                        string                              `json:"event,omitempty" description:"AO hook sub-command that produced this state (e.g. post-tool-use)."`
	ToolName                     string                              `json:"toolName,omitempty" description:"Native tool name, for tool-use hook events."`
	ToolUseID                    string                              `json:"toolUseId,omitempty" description:"Native tool-use id, for tool-use hook events."`
	SubagentID                   string                              `json:"subagentId,omitempty" description:"Native child agent id for this hook event."`
	RunningSubagentIDs           *[]string                           `json:"runningSubagentIds,omitempty" description:"Running Claude subagent ids observed in a parent Stop hook; empty means none, absent means no snapshot."`
	AgentSessionID               string                              `json:"agentSessionId,omitempty" description:"Native agent session identifier used to resume its transcript."`
	LatestUserPrompt             string                              `json:"latestUserPrompt,omitempty" maxLength:"16384" description:"Latest real user prompt exposed by the provider hook."`
	LatestAssistantUpdate        string                              `json:"latestAssistantUpdate,omitempty" maxLength:"16384" description:"Latest assistant update exposed by the provider hook."`
	FinalAssistantMessage        string                              `json:"finalAssistantMessage,omitempty" maxLength:"16384" description:"The agent's final message of the turn, kept for terminal turn history only."`
	TurnUserRequest              string                              `json:"turnUserRequest,omitempty" maxLength:"16384" description:"The user's request for the turn, kept for terminal turn history only."`
	Harness                      string                              `json:"harness,omitempty" maxLength:"64" description:"The agent whose hook sent this signal. A signal from an agent the session no longer runs is ignored."`
	ConversationCheckpointOrigin domain.ConversationCheckpointOrigin `json:"conversationCheckpointOrigin,omitempty" enum:"human,coordination" description:"Whether the main-turn boundary came from a human or AO coordination."`
	CoordinationID               string                              `json:"coordinationId,omitempty" description:"Opaque identity of an AO-authored semantic prompt accepted by the native agent."`
	ProviderTurnID               string                              `json:"providerTurnId,omitempty" description:"Native main-turn identity reported by the hook, when supported."`
	SubmissionID                 string                              `json:"submissionId,omitempty" maxLength:"36" description:"AO prompt-hook context correlation UUID, when supported."`
	TranscriptPath               string                              `json:"transcriptPath,omitempty" maxLength:"4096" description:"Read-only provider-native transcript path exposed by the hook."`
	LaunchID                     string                              `json:"launchId,omitempty" description:"AO process generation that produced the signal."`
	Entrypoint                   string                              `json:"entrypoint,omitempty" description:"Provider process-kind marker (Claude's CLAUDE_CODE_ENTRYPOINT) of the process that fired the hook."`
	ProcessID                    int                                 `json:"processId,omitempty" minimum:"0" description:"Process id of the provider process that fired the hook (Claude's CLAUDE_PID)."`
	Usage                        *UsageHookMetadata                  `json:"usage,omitempty" description:"Provider transcript metadata used by the local usage pipeline."`
	PRMayHaveChanged             bool                                `json:"prMayHaveChanged,omitempty" description:"The finished tool call probably changed the session's pull request (gh pr merge, git push), so AO re-reads it early."`
	CreatedPRs                   []string                            `json:"createdPRs,omitempty" maxItems:"16" description:"Pull or merge request URLs the finished tool call opened (gh pr create, glab mr create). AO attaches each to the session in the background and never takes one from another active session."`
}

// UsageHookMetadata is the transcript metadata carried by supported Claude
// Code and Codex hooks. It contains paths and identifiers only, never prompt or
// response content.
type UsageHookMetadata struct {
	Harness                domain.AgentHarness `json:"harness" enum:"claude-code,codex"`
	ProviderID             string              `json:"providerId,omitempty" description:"Canonical provider routing hint derived by the trusted local Claude hook."`
	TranscriptPath         string              `json:"transcriptPath,omitempty"`
	ModelID                string              `json:"modelId,omitempty"`
	SubagentID             string              `json:"subagentId,omitempty"`
	SubagentTranscriptPath string              `json:"subagentTranscriptPath,omitempty"`
}

// SetActivityResponse is the body of POST /api/v1/sessions/{sessionId}/activity.
type SetActivityResponse struct {
	OK        bool             `json:"ok"`
	SessionID domain.SessionID `json:"sessionId"`
	State     string           `json:"state"`
}

// CodewhaleLifecycleWebhookRequest is Codewhale v0.10's lifecycle webhook
// envelope. The thread id is process-local correlation, not the durable saved
// conversation UUID used for restore.
type CodewhaleLifecycleWebhookRequest struct {
	At    time.Time               `json:"at,omitempty"`
	Event CodewhaleLifecycleEvent `json:"event"`
}

// CodewhaleLifecycleEvent is the provider-owned RuntimeEventEnvelope nested in
// a lifecycle webhook delivery.
type CodewhaleLifecycleEvent struct {
	SchemaVersion int       `json:"schema_version"`
	Sequence      uint64    `json:"seq"`
	Event         string    `json:"event"`
	Kind          string    `json:"kind" enum:"session.started,turn.started,turn.completed,turn.failed,turn.interrupted,turn.stalled,session.ended,subagent.spawned,subagent.completed"`
	ThreadID      string    `json:"thread_id"`
	TurnID        string    `json:"turn_id,omitempty"`
	ItemID        *string   `json:"item_id,omitempty"`
	Timestamp     time.Time `json:"timestamp,omitempty"`
	CreatedAt     time.Time `json:"created_at,omitempty"`
	Payload       any       `json:"payload,omitempty"`
}

// SetReviewActivityRequest is the body of POST /api/v1/reviews/{reviewSessionID}/activity.
// AgentSessionID is the native reviewer conversation id used for reviewer
// restore. State is used for reviewer-pane live review presentation only; it
// does not mutate the worker session lifecycle row.
type SetReviewActivityRequest struct {
	State          string `json:"state,omitempty" enum:"active,idle,waiting_input,blocked,exited" description:"Reviewer activity state reported by a hook. Used for reviewer-pane live status, not worker session state."`
	Event          string `json:"event,omitempty" description:"AO hook sub-command that produced this signal."`
	AgentSessionID string `json:"agentSessionId,omitempty" description:"Native reviewer session identifier used to resume its transcript."`
	LaunchID       string `json:"launchId,omitempty" description:"AO process generation that produced the signal."`
}

// SetReviewActivityResponse is the body of POST /api/v1/reviews/{reviewSessionID}/activity.
type SetReviewActivityResponse struct {
	OK              bool   `json:"ok"`
	ReviewSessionID string `json:"reviewSessionId"`
}

// OrchestratorIDParam is the {id} path parameter for orchestrator routes.
type OrchestratorIDParam struct {
	ID string `path:"id" description:"Orchestrator session identifier, e.g. project-orchestrator."`
}

// ReviewSessionIDParam is the {reviewSessionID} path parameter for reviewer-owned routes.
type ReviewSessionIDParam struct {
	ID string `path:"reviewSessionID" description:"Reviewer session identifier, currently the per-harness review row id."`
}

// ReviewIDParam identifies a durable reviewer-owned conversation.
type ReviewIDParam struct {
	ReviewID string `path:"reviewId" description:"Reviewer conversation identifier."`
}

// SpawnOrchestratorRequest is the body of POST /api/v1/orchestrators.
type SpawnOrchestratorRequest struct {
	ProjectID domain.ProjectID `json:"projectId"`
	Clean     bool             `json:"clean,omitempty"`
	// Mode applies only when this request creates a project orchestrator. An
	// idempotent ensure returns the existing orchestrator unchanged, and a clean
	// replacement inherits the existing orchestrator's currently committed mode.
	Mode domain.SessionMode `json:"mode,omitempty" enum:"chat,tui"`
	// ApprovalMode is an optional per-session override. The UI uses the explicit
	// bypass value only after the user accepts an approval-less Chat fallback.
	ApprovalMode domain.PermissionMode `json:"approvalMode,omitempty" enum:"default,accept-edits,auto,bypass-permissions"`
}

// SpawnOrchestratorResponse is the body of POST /api/v1/orchestrators.
type SpawnOrchestratorResponse struct {
	Orchestrator OrchestratorResponse `json:"orchestrator"`
}

// OrchestratorResponse is the minimal orchestrator read model returned after spawn.
type OrchestratorResponse struct {
	ID          domain.SessionID `json:"id"`
	ProjectID   domain.ProjectID `json:"projectId"`
	ProjectName string           `json:"projectName,omitempty"`
}

// ListAgentsResponse is the body of GET /api/v1/agents.
type ListAgentsResponse = agentsvc.Inventory

// RefreshAgentsResponse is the body of POST /api/v1/agents/refresh.
type RefreshAgentsResponse = agentsvc.Inventory

// ProbeAgentResponse is the body of POST /api/v1/agents/{agent}/probe.
type ProbeAgentResponse = agentsvc.ProbeResult

// AgentReadinessResponse is the normalized cached or ensured harness view.
type AgentReadinessResponse = agentsvc.Readiness

// EnsureAgentReadinessRequest selects harnesses and the daemon freshness policy.
// An omitted or empty agentIds list selects all supported harnesses.
type EnsureAgentReadinessRequest struct {
	AgentIDs []string                     `json:"agentIds,omitempty"`
	Purpose  domain.AgentReadinessPurpose `json:"purpose" enum:"display,launch"`
}

// CodexAccountsResponse is the controller-owned, redacted cached account view.
type CodexAccountsResponse struct {
	ActiveAccountID      string                            `json:"activeAccountId,omitempty"`
	AccountRevision      int64                             `json:"accountRevision"`
	Accounts             []CodexAccountResponse            `json:"accounts"`
	Capabilities         CodexAccountCapabilitiesResponse  `json:"capabilities"`
	DeviceReconciliation CodexDeviceReconciliationResponse `json:"deviceReconciliation"`
	ActiveLogin          *CodexActiveLoginResponse         `json:"activeLogin,omitempty"`
	CurrentSwitch        *CodexAccountSwitchResponse       `json:"currentSwitch,omitempty"`
}

// CodexDeviceReconciliationResponse reports whether the device credential was
// locally associated with a saved account.
type CodexDeviceReconciliationResponse struct {
	Status                string     `json:"status" enum:"not_checked,checking,verified,temporarily_unavailable,blocked"`
	ActiveAccountVerified bool       `json:"activeAccountVerified"`
	ReasonCode            string     `json:"reasonCode"`
	Retryable             bool       `json:"retryable"`
	AttemptedAt           *time.Time `json:"attemptedAt,omitempty"`
	VerifiedAt            *time.Time `json:"verifiedAt,omitempty"`
	NextRetryAt           *time.Time `json:"nextRetryAt,omitempty"`
}

// CodexAccountResponse contains UI account facts without provider or storage identity.
type CodexAccountResponse struct {
	ID             string                            `json:"id"`
	Label          string                            `json:"label"`
	Status         string                            `json:"status" enum:"valid,signed_out,broken"`
	ReasonCode     string                            `json:"reasonCode"`
	Reason         string                            `json:"reason"`
	Active         bool                              `json:"active"`
	Authentication CodexAuthenticationResponse       `json:"authentication"`
	AuthMethod     string                            `json:"authMethod" enum:"chatgpt,api_key,other,unknown"`
	AccountEmail   *string                           `json:"accountEmail,omitempty"`
	Capacity       CodexAccountCapacityResponse      `json:"capacity"`
	UsageSummary   *CodexAccountUsageSummaryResponse `json:"usageSummary,omitempty"`
	CreatedAt      time.Time                         `json:"createdAt"`
}

// CodexAuthenticationResponse is the normalized authentication observation.
type CodexAuthenticationResponse struct {
	State       string     `json:"state" enum:"authorized,unauthorized,unknown,not_applicable"`
	Freshness   string     `json:"freshness" enum:"fresh,stale,checking"`
	CheckedAt   *time.Time `json:"checkedAt"`
	AttemptedAt *time.Time `json:"attemptedAt"`
	ReasonCode  string     `json:"reasonCode"`
	Reason      string     `json:"reason"`
}

// CodexAccountCapacityResponse is the normalized capacity display projection.
type CodexAccountCapacityResponse struct {
	State             string                            `json:"state" enum:"available,near_limit,exhausted,unknown,unsupported"`
	Freshness         string                            `json:"freshness" enum:"fresh,stale,checking"`
	Plan              *string                           `json:"plan,omitempty"`
	UsedPercent       *float64                          `json:"usedPercent,omitempty" minimum:"0" maximum:"100"`
	RemainingPercent  *float64                          `json:"remainingPercent,omitempty" minimum:"0" maximum:"100"`
	ResetsAt          *time.Time                        `json:"resetsAt,omitempty"`
	ObservedAt        *time.Time                        `json:"observedAt,omitempty"`
	CheckedAt         *time.Time                        `json:"checkedAt,omitempty"`
	AttemptedAt       *time.Time                        `json:"attemptedAt,omitempty"`
	ReasonCode        string                            `json:"reasonCode"`
	Reason            string                            `json:"reason"`
	Overall           *CodexCapacityBucketResponse      `json:"overall,omitempty"`
	AdditionalBuckets []CodexCapacityBucketResponse     `json:"additionalBuckets"`
	ResetCredits      *CodexResetCreditsSummaryResponse `json:"resetCredits,omitempty"`
}

// CodexCapacityBucketResponse omits the provider limit identifier.
type CodexCapacityBucketResponse struct {
	DisplayName *string                      `json:"displayName,omitempty"`
	Primary     *CodexCapacityWindowResponse `json:"primary,omitempty"`
	Secondary   *CodexCapacityWindowResponse `json:"secondary,omitempty"`
	Reached     string                       `json:"reached" enum:"not_reached,reached,unknown"`
}

// CodexCapacityWindowResponse contains a normalized provider meter window.
type CodexCapacityWindowResponse struct {
	UsedPercent           float64    `json:"usedPercent" minimum:"0" maximum:"100"`
	WindowDurationMinutes *int64     `json:"windowDurationMinutes,omitempty"`
	ResetsAt              *time.Time `json:"resetsAt,omitempty"`
}

// CodexResetCreditsSummaryResponse contains no provider reset-credit identity.
type CodexResetCreditsSummaryResponse struct {
	AvailableCount   int64      `json:"availableCount" minimum:"0"`
	NearestExpiresAt *time.Time `json:"nearestExpiresAt,omitempty"`
}

// CodexAccountUsageSummaryResponse contains normalized aggregate usage metrics.
type CodexAccountUsageSummaryResponse struct {
	LatestDayTokens           *int64    `json:"latestDayTokens,omitempty"`
	LatestDayStartDate        *string   `json:"latestDayStartDate,omitempty"`
	LifetimeTokens            *int64    `json:"lifetimeTokens,omitempty"`
	PeakDailyTokens           *int64    `json:"peakDailyTokens,omitempty"`
	LongestRunningTurnSeconds *int64    `json:"longestRunningTurnSeconds,omitempty"`
	CurrentStreakDays         *int64    `json:"currentStreakDays,omitempty"`
	LongestStreakDays         *int64    `json:"longestStreakDays,omitempty"`
	ObservedAt                time.Time `json:"observedAt"`
}

// CodexCapabilityObservationResponse is one UI-safe capability result.
type CodexCapabilityObservationResponse struct {
	State      string `json:"state" enum:"supported,unsupported,unknown"`
	ReasonCode string `json:"reasonCode"`
	Reason     string `json:"reason"`
}

// CodexAccountCapabilitiesResponse is the renderer-consumed capability view.
type CodexAccountCapabilitiesResponse struct {
	NativeLogin        CodexCapabilityObservationResponse `json:"nativeLogin"`
	ResetCreditConsume CodexCapabilityObservationResponse `json:"resetCreditConsume"`
	GlobalSwitch       CodexCapabilityObservationResponse `json:"globalSwitch"`
}

// EnsureCodexAccountsRequest selects accounts for display reads.
type EnsureCodexAccountsRequest struct {
	AccountIDs                []string `json:"accountIds,omitempty"`
	IncludeUsage              bool     `json:"includeUsage,omitempty"`
	ForceAuthentication       bool     `json:"forceAuthentication,omitempty"`
	ForceDeviceReconciliation bool     `json:"forceDeviceReconciliation,omitempty"`
}

// ConsumeCodexAccountResetCreditRequest identifies one idempotent provider
// reset attempt. The provider selects the available reset credit.
type ConsumeCodexAccountResetCreditRequest struct {
	IdempotencyKey string `json:"idempotencyKey" minLength:"1" maxLength:"200"`
}

// OpenCodexAccountLoginTerminalResponse is the standalone terminal opened for
// one pending account's native Codex login flow.
type OpenCodexAccountLoginTerminalResponse struct {
	Operation     CodexAccountLoginResponse         `json:"operation"`
	ShellTerminal CodexAccountLoginTerminalResponse `json:"shellTerminal"`
}

// CodexAccountLoginResponse is the redacted login-operation projection.
type CodexAccountLoginResponse struct {
	OperationID string                `json:"operationId"`
	AccountID   string                `json:"accountId,omitempty"`
	Status      string                `json:"status" enum:"pending,verifying,unauthorized,retryable,completed,cancelled,failed,expired"`
	ReasonCode  string                `json:"reasonCode"`
	Reason      string                `json:"reason"`
	Account     *CodexAccountResponse `json:"account,omitempty"`
	ExpiresAt   time.Time             `json:"expiresAt"`
}

// CodexActiveLoginResponse lets a renderer remount reattach to a live login.
type CodexActiveLoginResponse struct {
	OperationID   string                            `json:"operationId"`
	AccountID     string                            `json:"accountId,omitempty"`
	Status        string                            `json:"status" enum:"pending,verifying,unauthorized,retryable,completed,cancelled,failed,expired"`
	ReasonCode    string                            `json:"reasonCode"`
	Reason        string                            `json:"reason"`
	ExpiresAt     time.Time                         `json:"expiresAt"`
	ShellTerminal CodexAccountLoginTerminalResponse `json:"shellTerminal"`
}

// CodexAccountLoginTerminalResponse contains only the mux identity and display
// fields needed by the inline Settings terminal. Its private credential-home
// working directory is deliberately excluded from the public API.
type CodexAccountLoginTerminalResponse struct {
	HandleID  string    `json:"handleId"`
	Title     string    `json:"title"`
	CreatedAt time.Time `json:"createdAt"`
}

// StartCodexAccountSwitchRequest requests an idempotent global account change.
type StartCodexAccountSwitchRequest struct {
	TargetAccountID string `json:"targetAccountId" minLength:"1"`
	// ExpectedAccountRevision is accepted temporarily for older clients and ignored.
	ExpectedAccountRevision *int64 `json:"expectedAccountRevision,omitempty" minimum:"0" deprecated:"true"`
	IdempotencyKey          string `json:"idempotencyKey" minLength:"1"`
}

// CodexAccountSwitchPhase is the retained public switch lifecycle.
type CodexAccountSwitchPhase string

// CodexAccountSwitchResponse contains only safe AO identifiers and progress.
type CodexAccountSwitchResponse struct {
	ID                     string                  `json:"id"`
	SourceKind             string                  `json:"sourceKind" enum:"managed,device,none"`
	SourceAccountID        string                  `json:"sourceAccountId,omitempty"`
	TargetAccountID        string                  `json:"targetAccountId"`
	Phase                  CodexAccountSwitchPhase `json:"phase" enum:"requested,checkpointing_source,activating_target,recovery_required,completed,failed"`
	FailureCode            string                  `json:"failureCode,omitempty"`
	CredentialsCommittedAt *time.Time              `json:"credentialsCommittedAt,omitempty"`
	CreatedAt              time.Time               `json:"createdAt"`
	UpdatedAt              time.Time               `json:"updatedAt"`
	CompletedAt            *time.Time              `json:"completedAt,omitempty"`
}

// AgentModelsQuery reads a model catalog. Catalogs are device-wide: a project
// ID is accepted for compatibility and ignored; only a cloud credential scope
// caches separately.
type AgentModelsQuery struct {
	CatalogOnly bool   `query:"catalogOnly,omitempty" description:"Return catalog facts without reading session history for model recency. Cached catalogs are served while discovery refreshes in the background."`
	ProjectID   string `query:"projectId,omitempty" description:"Optional cloud credential scope. Any other value, including a project identifier, is ignored: model catalogs are cached per device, not per project."`
}

// AgentSkillsQuery names the project whose own skill folders are scanned
// alongside the user's.
type AgentSkillsQuery struct {
	ProjectID string `query:"projectId,omitempty" description:"Project whose skill folders are read before the user's. Omitted scans only the user's own skills."`
}

// AgentModelsRefreshQuery controls forced refresh versus cheap background
// revalidation for a device-wide model catalog.
type AgentModelsRefreshQuery struct {
	CatalogOnly bool   `query:"catalogOnly,omitempty" description:"Refresh the Harness Settings browsing catalog without session-history enrichment; FX includes all connections in a separate cache."`
	ProjectID   string `query:"projectId,omitempty" description:"Optional cloud credential scope. Any other value, including a project identifier, is ignored: model catalogs are cached per device, not per project."`
	Revalidate  bool   `query:"revalidate,omitempty" description:"When true, compare executable and config metadata before running discovery."`
}

// AgentModelsResponse is the normalized model picker for one agent.
type AgentModelsResponse = ports.AgentModelCatalog

// AgentModelEffortsQuery selects one advertised model whose reasoning levels
// to probe. The probe is independent from model discovery and never changes
// the saved model list.
type AgentModelEffortsQuery struct {
	Model     string `query:"model" required:"true" description:"Model ID from the agent's catalog whose advertised reasoning levels to probe."`
	ProjectID string `query:"projectId,omitempty" description:"Ignored: effort probes are device-local and never depend on a project or cloud credential scope."`
}

// AgentModelEffortsResponse is the reasoning levels one selected model advertised.
type AgentModelEffortsResponse = ports.AgentModelEfforts

// ListUsageSessionsQuery is the query string accepted by GET
// /api/v1/usage/sessions.
type ListUsageSessionsQuery struct {
	ProjectID domain.ProjectID `query:"projectId,omitempty" description:"Optional project id filter for dashboard cards."`
}

// UsageReportQuery selects the usage page's window.
type UsageReportQuery struct {
	Days      int              `query:"days,omitempty" minimum:"1" maximum:"90" description:"Days to read, today included. 1 reads the last 24 hours by hour. Defaults to 7."`
	Offset    int              `query:"offset,omitempty" minimum:"0" description:"Whole windows to step back: 1 with days=7 reads the week before this one. Defaults to 0."`
	TimeZone  string           `query:"tz,omitempty" description:"IANA time zone that days and hours are bucketed in. Defaults to UTC."`
	ProjectID domain.ProjectID `query:"projectId,omitempty" description:"Read one project only."`
}

// UsagePriceOverride is the user's own price for one stored model ID: rates in USD per million tokens, or a catalog model to price as.
type UsagePriceOverride struct {
	ModelID    string `json:"modelId" required:"true" maxLength:"256" description:"Model ID as usage rows store it."`
	Input      string `json:"inputUsdPerMillion,omitempty" description:"Decimal USD per million uncached input tokens. Set with output."`
	Output     string `json:"outputUsdPerMillion,omitempty" description:"Decimal USD per million output tokens. Set with input."`
	CacheRead  string `json:"cacheReadUsdPerMillion,omitempty" description:"Decimal USD per million cache-read tokens. Defaults to the input price."`
	CacheWrite string `json:"cacheWriteUsdPerMillion,omitempty" description:"Decimal USD per million cache-write tokens. Defaults to the input price."`
	PriceAs    string `json:"priceAs,omitempty" maxLength:"256" description:"Catalog model to price as, provider/model, in place of rates."`
}

// UsagePricesResponse is the saved model prices and the catalog models a model can price as.
type UsagePricesResponse struct {
	Overrides []UsagePriceOverride `json:"overrides" required:"true"`
	Models    []string             `json:"models" required:"true" description:"Catalog models a model can price as, provider/model."`
}

// UsagePricesRequest replaces the whole set of model prices.
type UsagePricesRequest struct {
	Overrides []UsagePriceOverride `json:"overrides" required:"true"`
}

// UsageLimitHistoryRequest turns keeping limit readings on or off.
type UsageLimitHistoryRequest struct {
	Enabled *bool `json:"enabled"`
}

// UsageLimitHistoryResponse is whether limit readings are now kept.
type UsageLimitHistoryResponse struct {
	Enabled bool `json:"enabled"`
}

// UsageLimitWindowsQuery is the period of limit readings to read.
type UsageLimitWindowsQuery struct {
	Days int `query:"days,omitempty" minimum:"1" maximum:"14" description:"Days of readings to read; they are kept for 14. Defaults to 7."`
}

// UsageLimitWindowsResponse is each login's five-hour and weekly windows over a period, built only from the limit readings AO took itself.
type UsageLimitWindowsResponse struct {
	Since          time.Time                `json:"since"`
	Until          time.Time                `json:"until"`
	FirstReadingAt *time.Time               `json:"firstReadingAt,omitempty"`
	Logins         []domain.UsageLimitLogin `json:"logins"`
}

// UsageCloudReportRequest is Cloud usage read from the control plane, to price and bucket like local usage.
type UsageCloudReportRequest struct {
	Days     int              `json:"days" minimum:"1" maximum:"90" description:"Days to read, today included. 1 reads the last 24 hours by hour. Defaults to 7."`
	Offset   int              `json:"offset,omitempty" minimum:"0" description:"Whole windows to step back. Defaults to 0."`
	TimeZone string           `json:"timeZone,omitempty" description:"IANA time zone that days and hours are bucketed in. Defaults to UTC."`
	Hours    []UsageCloudHour `json:"hours" required:"true" description:"The control plane's hourly rows (GET /me/token-usage/hours). Rows outside the window are left out."`
}

// UsageCloudHour is one hour of one Cloud session's usage of one model, as the control plane counts it.
type UsageCloudHour struct {
	Hour                       time.Time `json:"hour" required:"true"`
	SessionID                  string    `json:"sessionId" required:"true"`
	SessionTitle               string    `json:"sessionTitle,omitempty"`
	Harness                    string    `json:"harness,omitempty"`
	ProjectID                  string    `json:"projectId,omitempty"`
	Upstream                   string    `json:"upstream" required:"true" description:"The model API: anthropic, openai, chatgpt, openrouter or opencode."`
	Model                      string    `json:"model" required:"true"`
	Requests                   int64     `json:"requests" minimum:"0"`
	InputTokens                int64     `json:"inputTokens" minimum:"0" description:"Uncached input."`
	CacheCreationInputTokens   int64     `json:"cacheCreationInputTokens" minimum:"0"`
	CacheCreation1hInputTokens int64     `json:"cacheCreation1hInputTokens,omitempty" minimum:"0" description:"The part of cacheCreationInputTokens written with a one-hour lifetime."`
	CacheReadInputTokens       int64     `json:"cacheReadInputTokens" minimum:"0"`
	OutputTokens               int64     `json:"outputTokens" minimum:"0"`
	ServiceTier                string    `json:"serviceTier,omitempty" description:"The speed tier the requests ran at, such as fast or priority; empty is standard."`
	RequestInputAboveTokens    int64     `json:"requestInputAboveTokens,omitempty" minimum:"0" description:"A size every request's whole input was larger than, for long-context prices."`
}

// UsageReportResponse is token and estimated-cost usage over a window, by day or by hour in the requested time zone.
type UsageReportResponse struct {
	Days       int                          `json:"days"`
	TimeZone   string                       `json:"timeZone"`
	Resolution string                       `json:"resolution" enum:"day,hour"`
	Since      time.Time                    `json:"since"`
	Until      time.Time                    `json:"until"`
	Periods    []string                     `json:"periods" description:"Every bucket in the window, oldest first: 2006-01-02 by day, 2006-01-02T15:00 by hour."`
	Rows       []UsageReportRowResponse     `json:"rows"`
	Sessions   []UsageReportSessionResponse `json:"sessions"`
}

// UsageReportRowResponse is one period's usage for one harness, model and speed tier.
type UsageReportRowResponse struct {
	Period              string `json:"period"`
	Harness             string `json:"harness"`
	Model               string `json:"model"`
	Speed               string `json:"speed" description:"standard, priority, fast, flex, ultrafast, or unknown."`
	Events              int64  `json:"events"`
	PricedEvents        int64  `json:"pricedEvents"`
	InputTokens         int64  `json:"inputTokens" description:"Uncached input that was not written to the cache."`
	CacheReadTokens     int64  `json:"cacheReadTokens"`
	CacheWriteTokens    int64  `json:"cacheWriteTokens"`
	OutputTokens        int64  `json:"outputTokens"`
	InputCostNanos      int64  `json:"inputCostNanos"`
	CacheReadCostNanos  int64  `json:"cacheReadCostNanos"`
	CacheWriteCostNanos int64  `json:"cacheWriteCostNanos"`
	OutputCostNanos     int64  `json:"outputCostNanos"`
	CostNanos           int64  `json:"costNanos"`
	PremiumNanos        int64  `json:"premiumNanos" description:"Part of costNanos above standard rates, from priority, fast or ultrafast processing."`
	CacheSavingsNanos   int64  `json:"cacheSavingsNanos" description:"What cache reads saved against paying input rates for those tokens."`
}

// UsageReportSessionResponse is one session's usage over the report window.
type UsageReportSessionResponse struct {
	SessionID    string    `json:"sessionId"`
	ProjectID    string    `json:"projectId,omitempty"`
	Harness      string    `json:"harness"`
	Title        string    `json:"title"`
	Events       int64     `json:"events"`
	PricedEvents int64     `json:"pricedEvents"`
	Tokens       int64     `json:"tokens"`
	CostNanos    int64     `json:"costNanos"`
	LastUsedAt   time.Time `json:"lastUsedAt"`
}

// EstimatedCostResponse is a nano-USD estimate reused at every usage summary
// scope. Coverage stays an API fact for aggregation, catalog backfills, and
// contextual disclosure; it is never a pricing label or a mathematical
// qualifier on the presented value.
type EstimatedCostResponse struct {
	TotalNanos          int64  `json:"totalNanos" minimum:"0" format:"int64"`
	InputNanos          *int64 `json:"inputNanos" minimum:"0" format:"int64" description:"Every non-cache-read input charge, cache writes included."`
	CachedInputNanos    *int64 `json:"cachedInputNanos" minimum:"0" format:"int64"`
	OutputNanos         *int64 `json:"outputNanos" minimum:"0" format:"int64"`
	Coverage            string `json:"coverage" enum:"complete,partial"`
	ProviderAttribution string `json:"providerAttribution" enum:"observed,inferred,mixed" description:"Whether contributing billing providers were detected, inferred from model ownership, or both."`
}

// CompactSessionUsageResponse is one session card's usage summary.
type CompactSessionUsageResponse struct {
	SessionID       domain.SessionID       `json:"sessionId"`
	ProcessedTokens *int64                 `json:"processedTokens" minimum:"0" description:"Canonical input plus output. Null when either component is unknown."`
	TotalTokens     int64                  `json:"totalTokens" minimum:"0" description:"Deprecated compatibility alias for processedTokens."`
	Incomplete      bool                   `json:"incomplete"`
	EstimatedCost   *EstimatedCostResponse `json:"estimatedCost"`
}

// ListCompactSessionUsageResponse is the batch dashboard usage response.
type ListCompactSessionUsageResponse struct {
	Sessions []CompactSessionUsageResponse `json:"sessions"`
}

// BackgroundTaskResponse is provider-owned background work, not an OS process.
type BackgroundTaskResponse struct {
	ID          string     `json:"id"`
	RunID       string     `json:"runId,omitempty"`
	Kind        string     `json:"kind" enum:"shell,agent,other"`
	Description string     `json:"description"`
	Command     string     `json:"command,omitempty" description:"The shell command line, when the provider reports one. Credentials in it are redacted."`
	State       string     `json:"state" enum:"running,paused,completed,failed,stopped"`
	StartedAt   *time.Time `json:"startedAt,omitempty" description:"When the provider started the task, or else when the daemon first observed it."`
	EndedAt     *time.Time `json:"endedAt,omitempty"`
	Stoppable   bool       `json:"stoppable,omitempty" description:"True when this provider can stop this running task."`
}

// BackgroundTaskOutputResponse is one background task's recent output.
type BackgroundTaskOutputResponse struct {
	SessionID    domain.SessionID `json:"sessionId"`
	TaskID       string           `json:"taskId"`
	Availability string           `json:"availability" enum:"ready,unavailable" description:"unavailable when this provider or session cannot report the task's output; output is then empty."`
	Output       string           `json:"output" description:"The most recent output: at most the last 200 lines and 64 KB, with terminal escapes and control characters removed."`
	Truncated    bool             `json:"truncated,omitempty" description:"True when older output was left out or is missing."`
	Stale        bool             `json:"stale,omitempty" description:"True when the provider stopped sending this task's output, so anything it printed since is missing."`
	// LogOutsideWorkspace explains an output without the task's log.
	LogOutsideWorkspace bool `json:"logOutsideWorkspace,omitempty" description:"True when the task's command writes its output to a log file outside the session's workspace, which is not read."`
	// LogOmitted marks output without the task's log, which can't be shown as this run's.
	LogOmitted bool   `json:"logOmitted,omitempty" description:"True when the task's command writes a log that output leaves out because it can't be shown as this run's: a later run writes the same file, the file was written after the run ended, or the run's final log isn't kept yet and no earlier read of it was saved. Output then holds only what the task printed itself."`
	RunID      string `json:"runId,omitempty" description:"The run this output belongs to, when the provider gives runs their own ID. Output for another run of a reused task ID is not the requested run's."`
}

// BackgroundTaskIDParam names one provider-owned background task.
type BackgroundTaskIDParam struct {
	TaskID string `path:"taskId" description:"Provider-scoped background task identifier."`
}

// BackgroundTasksResponse distinguishes unavailable reporting from no live tasks.
type BackgroundTasksResponse struct {
	SessionID            domain.SessionID         `json:"sessionId"`
	ControllerGeneration string                   `json:"controllerGeneration"`
	Availability         string                   `json:"availability" enum:"ready,partial,unavailable"`
	Watching             bool                     `json:"watching,omitempty"`
	ObservedAt           *time.Time               `json:"observedAt,omitempty"`
	Tasks                []BackgroundTaskResponse `json:"tasks"`
}

// ListBackgroundTasksResponse batches readings for already attached providers.
type ListBackgroundTasksResponse struct {
	Sessions []BackgroundTasksResponse `json:"sessions"`
}

// SessionMemoryProcessResponse is one process in a session's runtime tree.
type SessionMemoryProcessResponse struct {
	PID        int     `json:"pid"`
	PPID       int     `json:"ppid"`
	RSSBytes   uint64  `json:"rssBytes" minimum:"0"`
	CPUPercent float64 `json:"cpuPercent" minimum:"0" description:"Share of one core used since the previous sample; zero on the first."`
	Command    string  `json:"command"`
	// GPUPercent is this process's GPU share where the platform measures it.
	GPUPercent     float64 `json:"gpuPercent" minimum:"0" description:"GPU utilization share where measured; unmeasured reads as zero with gpuMeasured false."`
	GPUMeasured    bool    `json:"gpuMeasured" description:"True where a per-process GPU utilization reading was reported for this process."`
	GPUMemoryBytes uint64  `json:"gpuMemoryBytes" minimum:"0" description:"Device memory attributed to this process where reported."`
}

// SessionMemoryResponse is the resident memory of one live session's process
// tree at sampledAt. Sessions without a live runtime are absent, never zero.
type SessionMemoryResponse struct {
	SessionID      domain.SessionID               `json:"sessionId"`
	RSSBytes       uint64                         `json:"rssBytes" minimum:"0" description:"Resident set size summed over the runtime process tree."`
	ProcessCount   int                            `json:"processCount" minimum:"0"`
	CPUPercent     float64                        `json:"cpuPercent" minimum:"0" description:"Share of one core the whole tree used since the previous sample; zero on the first."`
	GPUPercent     float64                        `json:"gpuPercent" minimum:"0" description:"Summed measured per-process GPU shares in the tree."`
	GPUMeasured    bool                           `json:"gpuMeasured" description:"True where the platform can measure per-process GPU utilization, so a zero share is measured idle; false where it cannot."`
	GPUMemoryBytes uint64                         `json:"gpuMemoryBytes" minimum:"0" description:"Device memory summed over measured processes in the tree."`
	SampledAt      time.Time                      `json:"sampledAt"`
	Processes      []SessionMemoryProcessResponse `json:"processes"`
	// Activity is what the agent has been doing, from its tool hooks. Absent
	// for harnesses that emit none (the process tree is all there is).
	Activity *SessionActivityResponse `json:"activity,omitempty"`
}

// SessionStepResponse is one tool call the agent made: which kind of tool
// and when. Deliberately not what it was given; the window is a glance.
type SessionStepResponse struct {
	Tool      string     `json:"tool"`
	StartedAt time.Time  `json:"startedAt"`
	EndedAt   *time.Time `json:"endedAt,omitempty" description:"Absent while the tool is still running."`
	Failed    bool       `json:"failed"`
}

// SessionActivityResponse is the step in flight and the last few finished.
type SessionActivityResponse struct {
	Current *SessionStepResponse `json:"current,omitempty"`
	// Recent is newest first, at most a handful.
	Recent []SessionStepResponse `json:"recent"`
}

// ListSessionMemoryResponse is the batch memory reading for the board.
type ListSessionMemoryResponse struct {
	Sessions []SessionMemoryResponse `json:"sessions"`
	// System is host RAM for the panel's total bar. Absent where the
	// platform can't be read.
	System *SystemMemoryResponse `json:"system,omitempty"`
	// App is the resident memory of everything AO runs (daemon, desktop
	// shell, every live session), for the topbar pressure indicator.
	App *AppMemoryResponse `json:"app,omitempty"`
}

// AppMemoryResponse is everything AO runs at sample time, with AO's own
// daemon and shell broken out so the panel can pin them as their own row.
type AppMemoryResponse struct {
	RSSBytes       uint64  `json:"rssBytes" minimum:"0"`
	ProcessCount   int     `json:"processCount" minimum:"0"`
	CPUPercent     float64 `json:"cpuPercent" minimum:"0"`
	CPUMeasured    bool    `json:"cpuMeasured" description:"False when there was no earlier sample to measure against: cpuPercent is unknown, not zero."`
	GPUPercent     float64 `json:"gpuPercent" minimum:"0" description:"Summed measured per-process GPU shares across everything AO runs."`
	GPUMeasured    bool    `json:"gpuMeasured" description:"True where the platform can measure per-process GPU utilization, so a zero share is measured idle; false where it cannot."`
	GPUMemoryBytes uint64  `json:"gpuMemoryBytes" minimum:"0"`
	// Own is the daemon and desktop shell alone, without any session.
	Own *SessionMemoryResponse `json:"own,omitempty"`
	// Reviewers is memory held by live reviewer panes, named separately from
	// Own because a reviewer has no session row: its identity is the review
	// it belongs to, and it can outlive the worker that spawned it.
	Reviewers []ReviewerMemoryResponse `json:"reviewers,omitempty"`
}

// ReviewerMemoryResponse is one live reviewer pane's process-tree reading,
// attributed back to the review record that owns it (never a session).
type ReviewerMemoryResponse struct {
	ReviewID  string                `json:"reviewId"`
	SessionID domain.SessionID      `json:"sessionId" description:"The worker session this reviewer reviews, not the reviewer's own identity."`
	Harness   string                `json:"harness"`
	Memory    SessionMemoryResponse `json:"memory"`
}

// SystemMemoryResponse is the host's headroom at sample time. The pressure
// light reads this, never AO's share: a machine about to swap is red whoever
// holds the memory.
type SystemMemoryResponse struct {
	TotalBytes     uint64 `json:"totalBytes" minimum:"0"`
	AvailableBytes uint64 `json:"availableBytes" minimum:"0" description:"What the kernel would hand out without swapping (MemAvailable)."`
	SwapTotalBytes uint64 `json:"swapTotalBytes" minimum:"0"`
	SwapUsedBytes  uint64 `json:"swapUsedBytes" minimum:"0"`
	// SwapBytesPerSec is how fast pages moved to or from swap since the
	// previous sample. Sustained non-zero is the frozen-cursor signal.
	SwapBytesPerSec float64 `json:"swapBytesPerSec" minimum:"0"`
	CPUCount        int     `json:"cpuCount" minimum:"0"`
	// Load1 is the one-minute load average; over cpuCount means work is
	// queueing. -1 on a platform with no such concept (Windows); never
	// otherwise negative.
	Load1 float64 `json:"load1"`
	// CPUPercent is how busy the whole host was since the previous sample,
	// 0..100 across all cores; zero on the first sample.
	CPUPercent float64 `json:"cpuPercent" minimum:"0"`
	// CPUMeasured is false when there was no earlier sample to measure
	// against: cpuPercent is unknown, not zero.
	CPUMeasured bool `json:"cpuMeasured"`
	// GPUSupported reports a machine-wide GPU reading on this platform.
	GPUSupported bool `json:"gpuSupported" description:"False where no machine-wide GPU reading is available on this platform."`
	// GPUPerProcessSupported reports the platform can attribute GPU
	// utilization to individual processes.
	GPUPerProcessSupported bool `json:"gpuPerProcessSupported" description:"True where the platform can attribute GPU utilization to processes; false where it reports only the device."`
	// GPUPercent is the GPU's busy share at sample time, summed across devices where the host has more than one (0..100 per device).
	GPUPercent float64 `json:"gpuPercent" minimum:"0"`
	// GPUUsedBytes and GPUTotalBytes are device memory where reported;
	// a zero total means unknown, not a deviceless machine.
	GPUUsedBytes  uint64 `json:"gpuUsedBytes" minimum:"0"`
	GPUTotalBytes uint64 `json:"gpuTotalBytes" minimum:"0"`
	GPUName       string `json:"gpuName,omitempty" description:"Device name where the platform reports one."`
	// PressureRaw is the kernel's memory-pressure figure: PSI "some avg10"
	// (percent of the last ten seconds a task stalled on memory) on Linux,
	// macOS's own kernel pressure level (1/2/4) on macOS, or 100 minus the
	// available percent where neither is available. Clients derive
	// fine / tight-soon / tight from it.
	PressureRaw float64 `json:"pressureRaw" minimum:"0"`
	// PressureSource says which reading produced pressureRaw.
	PressureSource string `json:"pressureSource" enum:"psi,available_pct,memorystatus"`
}

// MemoryPressureResponse is the machine's memory-pressure verdict alone, the
// same two fields SystemMemoryResponse carries, read without sampling any
// process so the board can poll it often.
type MemoryPressureResponse struct {
	PressureRaw    float64 `json:"pressureRaw" minimum:"0"`
	PressureSource string  `json:"pressureSource" enum:"psi,available_pct,memorystatus"`
}

// SystemRequirementsResponse is the body of GET /api/v1/system/requirements.
type SystemRequirementsResponse = systemcheck.Report

// GitHubAuthRequirementResponse is the advisory GitHub credential probe.
type GitHubAuthRequirementResponse = systemcheck.Requirement

// InstallTargetParam is the {target} path parameter for /system/install routes.
type InstallTargetParam struct {
	Target string `path:"target" enum:"gh,claude,codex,opencode,opencode-v2,copilot,cloudflared,cua-driver" description:"Install target identifier: gh, claude, codex, opencode, opencode-v2, copilot, cloudflared, or cua-driver."`
}

// ComputerUseStatusQuery narrows GET /api/v1/computer-use/status to in-memory
// fields when a caller only needs remote routing state.
type ComputerUseStatusQuery struct {
	Summary bool `query:"summary,omitempty" description:"When true, skip cua-driver CLI probes and return in-memory platform and remote routing status only."`
}

// ComputerUseStatusResponse is the body of GET /api/v1/computer-use/status and
// of the daemon-start and permission-grant actions.
type ComputerUseStatusResponse = computeruse.Status

// ComputerUseCallRequest is the body of POST /api/v1/computer-use/call.
type ComputerUseCallRequest = computeruse.CallRequest

// ComputerUseCallResponse is the body of POST /api/v1/computer-use/call.
type ComputerUseCallResponse = computeruse.CallResult

// ComputerUseDoctorResponse is the body of GET /api/v1/computer-use/doctor.
type ComputerUseDoctorResponse struct {
	Report string `json:"report" description:"Cua Driver's own environment report (cua-driver doctor)."`
}

// ComputerUseAgentToolsResponse lists the driver tools AO offers agents as
// MCP tools, with their input schemas.
type ComputerUseAgentToolsResponse struct {
	Tools []computeruse.AgentTool `json:"tools"`
}

// ComputerUseRemoteSettings is the body of GET /api/v1/computer-use/remote and
// of every change to it. It never carries the stored credential.
type ComputerUseRemoteSettings = computeruse.RemoteSettings

// UpdateComputerUseRemoteDeviceRequest turns one paired computer's row in
// "Other computers" on or off.
type UpdateComputerUseRemoteDeviceRequest struct {
	On *bool `json:"on"`
}

// UpdateComputerUseRemoteTargetRequest is a saved host's new address and
// credential, applied to the stored target when it names that host.
type UpdateComputerUseRemoteTargetRequest struct {
	HostID     string `json:"hostId"`
	URL        string `json:"url"`
	Credential string `json:"credential"`
}

// ComputerUseRemoteDevicePath names the paired device a row belongs to.
type ComputerUseRemoteDevicePath struct {
	DeviceID string `path:"deviceId" description:"The paired device's ID."`
}

// RemoteComputerUseToolsQuery names the calling computer's host, so its row
// can be matched to the Mac that lends it a screen.
type RemoteComputerUseToolsQuery struct {
	CallerHostID string `query:"callerHostId,omitempty" description:"The calling computer's host ID."`
}

// RemoteComputerUseOfferResponse is the body of GET
// /api/v1/remote-computer-use/status.
type RemoteComputerUseOfferResponse = computeruse.RemoteOffer

// RemoteComputerUseCallRequest is the body of POST
// /api/v1/remote-computer-use/call.
type RemoteComputerUseCallRequest = computeruse.RemoteCallRequest

// RemoteComputerUseCallResponse is the body of POST
// /api/v1/remote-computer-use/call.
type RemoteComputerUseCallResponse = computeruse.RemoteCallResult

// ComputerUseTimelineResponse is the body of
// GET /api/v1/computer-use/sessions/{sessionId}/timeline: the session's
// computer-use calls, oldest first.
type ComputerUseTimelineResponse struct {
	Entries []computeruse.TimelineEntry `json:"entries"`
}

// ComputerUseSessionTargetResponse is the body of
// GET /api/v1/computer-use/sessions/{sessionId}/target.
type ComputerUseSessionTargetResponse struct {
	Target string `json:"target,omitempty" description:"Where the session's computer-use calls run: \"local\" or the remote host ID. A session that started before computer use moved keeps its own, unless the user moved it from its panel. Absent when the daemon has not seen the session start or call since it started."`
}

// ComputerUseScreenshotParam names one saved screenshot.
type ComputerUseScreenshotParam struct {
	Name string `path:"name" description:"Screenshot file name from a timeline entry."`
}

// StartInstallResponse is the body of POST /api/v1/system/install/{target} (202).
type StartInstallResponse = systeminstall.Job

// InstallStatusResponse is the body of GET /api/v1/system/install/{target}.
type InstallStatusResponse = systeminstall.Job

// AutomationIDParam identifies a recurring definition.
type AutomationIDParam struct {
	AutomationID string `path:"automationId" description:"Automation identifier."`
}

// ListAutomationsQuery describes filters and pagination for automation definitions.
type ListAutomationsQuery struct {
	ProjectID string `query:"projectId,omitempty"`
	Enabled   *bool  `query:"enabled,omitempty"`
	Limit     int    `query:"limit,omitempty" minimum:"1" maximum:"100"`
	Cursor    string `query:"cursor,omitempty"`
}

// ListAutomationRunsQuery describes pagination for an automation's run history.
type ListAutomationRunsQuery struct {
	Limit  int    `query:"limit,omitempty" minimum:"1" maximum:"100"`
	Cursor string `query:"cursor,omitempty"`
}

// CreateAutomationRequest is the body accepted when creating an automation.
type CreateAutomationRequest struct {
	ProjectID   string `json:"projectId"`
	DisplayName string `json:"displayName"`
	Prompt      string `json:"prompt"`
	UseCase     string `json:"useCase,omitempty" enum:"pr_review,issue_triage,repo_digest,ci_triage,release_notes,security_audit,dependency_maintenance,docs_maintenance,other,unknown"`
	TemplateID  string `json:"templateId,omitempty" enum:"custom,daily_pr_review_v1,daily_issue_triage_v1,weekly_release_notes_v1"`
	Kind        string `json:"kind" enum:"worker,orchestrator"`
	Harness     string `json:"harness,omitempty"`
	RRule       string `json:"rrule,omitempty"`
	Cron        string `json:"cron,omitempty"`
	Timezone    string `json:"timezone,omitempty"`
	Enabled     *bool  `json:"enabled,omitempty"`
	Model       string `json:"model,omitempty"`
	Mode        string `json:"mode,omitempty"`
	Effort      string `json:"effort,omitempty"`

	Trigger             string   `json:"trigger,omitempty" enum:"schedule,call"`
	HookSecret          string   `json:"hookSecret,omitempty"`
	HookSignatureHeader string   `json:"hookSignatureHeader,omitempty"`
	HookFilters         []string `json:"hookFilters,omitempty"`
	HookDedupeKey       string   `json:"hookDedupeKey,omitempty"`
	ContinueSession     *bool    `json:"continueSession,omitempty"`
}

// UpdateAutomationRequest is the partial body accepted when updating an automation.
type UpdateAutomationRequest struct {
	DisplayName *string `json:"displayName,omitempty"`
	Prompt      *string `json:"prompt,omitempty"`
	UseCase     *string `json:"useCase,omitempty" enum:"pr_review,issue_triage,repo_digest,ci_triage,release_notes,security_audit,dependency_maintenance,docs_maintenance,other,unknown"`
	Kind        *string `json:"kind,omitempty" enum:"worker,orchestrator"`
	Harness     *string `json:"harness,omitempty"`
	RRule       *string `json:"rrule,omitempty"`
	Cron        *string `json:"cron,omitempty"`
	Timezone    *string `json:"timezone,omitempty"`
	Enabled     *bool   `json:"enabled,omitempty"`
	Model       *string `json:"model,omitempty"`
	Mode        *string `json:"mode,omitempty"`
	Effort      *string `json:"effort,omitempty"`

	HookSecret          *string   `json:"hookSecret,omitempty"`
	HookSignatureHeader *string   `json:"hookSignatureHeader,omitempty"`
	HookFilters         *[]string `json:"hookFilters,omitempty"`
	HookDedupeKey       *string   `json:"hookDedupeKey,omitempty"`
	ContinueSession     *bool     `json:"continueSession,omitempty"`
}

// AutomationRunSummaryResponse is the latest-run projection attached to a definition.
type AutomationRunSummaryResponse struct {
	ID           string     `json:"id"`
	Status       string     `json:"status" enum:"pending,spawning,running,completed,failed"`
	ScheduledFor time.Time  `json:"scheduledFor"`
	SessionID    string     `json:"sessionId,omitempty"`
	ErrorMessage string     `json:"errorMessage,omitempty"`
	StartedAt    *time.Time `json:"startedAt,omitempty"`
	FinishedAt   *time.Time `json:"finishedAt,omitempty"`
	// Manual is true for a run a person started with Run now.
	Manual bool `json:"manual,omitempty"`
}

// AutomationResponse is the API representation of an automation definition.
type AutomationResponse struct {
	ID          string                        `json:"id"`
	ProjectID   string                        `json:"projectId"`
	DisplayName string                        `json:"displayName"`
	Prompt      string                        `json:"prompt"`
	UseCase     string                        `json:"useCase" enum:"pr_review,issue_triage,repo_digest,ci_triage,release_notes,security_audit,dependency_maintenance,docs_maintenance,other,unknown"`
	TemplateID  string                        `json:"templateId" enum:"custom,daily_pr_review_v1,daily_issue_triage_v1,weekly_release_notes_v1"`
	Kind        string                        `json:"kind" enum:"worker,orchestrator"`
	Harness     string                        `json:"harness,omitempty"`
	RRule       string                        `json:"rrule"`
	Timezone    string                        `json:"timezone"`
	Enabled     bool                          `json:"enabled"`
	NextRunAt   time.Time                     `json:"nextRunAt"`
	LastRunAt   *time.Time                    `json:"lastRunAt,omitempty"`
	CreatedAt   time.Time                     `json:"createdAt"`
	UpdatedAt   time.Time                     `json:"updatedAt"`
	LatestRun   *AutomationRunSummaryResponse `json:"latestRun,omitempty"`
	ActiveRun   *AutomationRunSummaryResponse `json:"activeRun,omitempty"`
	Model       string                        `json:"model,omitempty"`
	Mode        string                        `json:"mode,omitempty"`
	Effort      string                        `json:"effort,omitempty"`

	Trigger             string   `json:"trigger" enum:"schedule,call"`
	HookKey             string   `json:"hookKey,omitempty"`
	HookSecretSet       bool     `json:"hookSecretSet,omitempty"`
	HookSignatureHeader string   `json:"hookSignatureHeader,omitempty"`
	HookFilters         []string `json:"hookFilters,omitempty"`
	HookDedupeKey       string   `json:"hookDedupeKey,omitempty"`
	ContinueSession     bool     `json:"continueSession" description:"Off (the default), each run starts a new session with only the prompt. On, a run sends its prompt as a new message to the previous run's session when that session still exists, has not ended, runs in Chat and is on the automation's agent, resuming a stopped agent first; otherwise it starts a new session, which later runs continue. A run in a kept session completes when its turn does, and the session stays open for the next run."`
}

// HookCallResponse reports what happened to one call to /hooks/{hookKey}.
type HookCallResponse struct {
	Status string `json:"status" enum:"accepted,ignored,duplicate"`
	RunID  string `json:"runId,omitempty"`
}

// AutomationEnvelope wraps one automation response.
type AutomationEnvelope struct {
	Automation AutomationResponse `json:"automation"`
}

// ListAutomationsResponse is one page of automation definitions.
type ListAutomationsResponse struct {
	Automations []AutomationResponse `json:"automations"`
	NextCursor  string               `json:"nextCursor,omitempty"`
}

// AutomationRunResponse is the API representation of one scheduled occurrence.
type AutomationRunResponse struct {
	ID             string     `json:"id"`
	AutomationID   string     `json:"automationId"`
	ScheduledFor   time.Time  `json:"scheduledFor"`
	SessionID      string     `json:"sessionId,omitempty"`
	Status         string     `json:"status" enum:"pending,spawning,running,completed,failed"`
	AttemptCount   int64      `json:"attemptCount"`
	ClaimedAt      *time.Time `json:"claimedAt,omitempty"`
	LeaseExpiresAt *time.Time `json:"leaseExpiresAt,omitempty"`
	StartedAt      *time.Time `json:"startedAt,omitempty"`
	FinishedAt     *time.Time `json:"finishedAt,omitempty"`
	ErrorMessage   string     `json:"errorMessage,omitempty"`
	CreatedAt      time.Time  `json:"createdAt"`
	UpdatedAt      time.Time  `json:"updatedAt"`
	// Manual is true for a run a person started with Run now.
	Manual bool `json:"manual,omitempty"`
}

// AutomationRunEnvelope wraps one automation run response.
type AutomationRunEnvelope struct {
	Run AutomationRunResponse `json:"run"`
}

// ListAutomationRunsResponse is one page of automation run history.
type ListAutomationRunsResponse struct {
	Runs       []AutomationRunResponse `json:"runs"`
	NextCursor string                  `json:"nextCursor,omitempty"`
}

// AgentInstallResponse is shared by the agent harness start and status routes.
type AgentInstallResponse = systeminstall.Job

// AgentUpdateAdvisoryQuery allows an explicit user action to bypass cached version evidence.
type AgentUpdateAdvisoryQuery struct {
	Refresh bool `query:"refresh,omitempty" description:"Re-probe the installed binary, ownership and latest release instead of reusing cached advisory evidence."`
}

// StartAgentInstallRequest selects one method returned by the installer
// catalog. The daemon still owns the argv behind the method id.
type StartAgentInstallRequest struct {
	Method          string                       `json:"method,omitempty" description:"Server-issued installation method id. Omit to use the recommended viable method for an install or reinstall, and the method that owns the installed copy for an update."`
	Operation       systeminstall.AgentOperation `json:"operation,omitempty" enum:"install,reinstall,update" description:"Requested operation. Defaults to install for older clients."`
	ExpectedVersion string                       `json:"expectedVersion,omitempty" description:"For updates, the available version explicitly approved by the user. The update must reach it. It is installed only when it lies between the installed version and the latest release AO found; otherwise that latest release is installed. A version at or below the installed one, or one sent with another operation, is rejected with INVALID_UPDATE_VERSION."`
}

// AgentInstallJobsResponse hydrates Settings with the latest durable job for
// every harness that has been installed or verified.
type AgentInstallJobsResponse struct {
	Jobs []systeminstall.Job `json:"jobs"`
}

// ListNotificationsQuery is the query string accepted by GET /api/v1/notifications.
type ListNotificationsQuery struct {
	Status string `query:"status,omitempty" enum:"unread,all,unresolved" description:"Notification filter. Defaults to unread (unseen); unresolved returns notifications whose underlying issue is still open; all includes read history."`
	Limit  int    `query:"limit,omitempty" minimum:"1" maximum:"100" description:"Maximum notifications to return. Defaults to 100."`
	Cursor string `query:"cursor,omitempty" description:"Opaque cursor returned by the previous page."`
}

// NotificationStreamQuery is the query string accepted by GET /api/v1/notifications/stream.
type NotificationStreamQuery struct {
	ProjectID string `query:"projectId,omitempty" description:"Optional project id filter for live notifications."`
}

// NotificationIDParam is the {id} path parameter shared by notification routes.
type NotificationIDParam struct {
	ID string `path:"id" description:"Notification identifier."`
}

// NotificationTarget is the dashboard navigation target for a notification.
type NotificationTarget struct {
	Kind      string `json:"kind" enum:"session,pr"`
	SessionID string `json:"sessionId"`
	PRURL     string `json:"prUrl,omitempty"`
}

// NotificationResponse is one stored notification returned by the API.
type NotificationResponse struct {
	ID        string    `json:"id"`
	SessionID string    `json:"sessionId"`
	ProjectID string    `json:"projectId"`
	PRURL     string    `json:"prUrl"`
	Type      string    `json:"type" enum:"needs_input,ready_to_merge,pr_merged,pr_closed_unmerged,review_completed,review_changes_requested,orchestrator_message,turn_finished"`
	Title     string    `json:"title"`
	Body      string    `json:"body"`
	Status    string    `json:"status" enum:"unread,read" description:"Seen state. unread means the user has not seen it yet: opening the notification panel, viewing its session, or AO resolving it reads it."`
	CreatedAt time.Time `json:"createdAt"`
	// ResolvedAt is set by AO when the underlying issue goes away (the session
	// received its input, the PR stopped waiting on a merge). Absent means the
	// issue is still open. There is no user-facing action that sets it.
	ResolvedAt *time.Time         `json:"resolvedAt,omitempty"`
	Target     NotificationTarget `json:"target"`
}

// ListNotificationsResponse is one history page from GET /api/v1/notifications.
type ListNotificationsResponse struct {
	Notifications   []NotificationResponse `json:"notifications"`
	NextCursor      string                 `json:"nextCursor,omitempty"`
	UnreadCount     int                    `json:"unreadCount"`
	UnresolvedCount int                    `json:"unresolvedCount"`
}

// MarkNotificationReadRequest is the body of PATCH /api/v1/notifications/{id}.
type MarkNotificationReadRequest struct {
	Status string `json:"status" enum:"read" description:"V1 supports only marking an unread notification read."`
}

// NotificationEnvelope is the { notification } response body for notification mutations.
type NotificationEnvelope struct {
	Notification NotificationResponse `json:"notification"`
}

// ShellTerminalHandleIDParam is the {handleId} path parameter for shell
// terminal routes. It is the runtime handle the terminal mux attaches to, not
// a session id.
type ShellTerminalHandleIDParam struct {
	HandleID string `path:"handleId" description:"Shell terminal runtime handle identifier."`
}

// OpenShellTerminalRequest is the body of POST /api/v1/shell-terminals.
type OpenShellTerminalRequest struct {
	ProjectID     string `json:"projectId,omitempty" description:"Project whose root the shell starts in. Omitted opens the shell in the daemon data dir."`
	SessionID     string `json:"sessionId,omitempty" description:"Agent session the shell is scoped to, so it appears only in that session's tab strip. Omitted makes it a standalone shell."`
	Shell         string `json:"shell,omitempty" description:"Shell to launch: auto (the user's default shell), an executable path, or on Windows a selector (git-bash, pwsh, powershell, cmd, wsl)."`
	StartOnAttach bool   `json:"startOnAttach,omitempty" description:"Start the shell when the requesting client attaches with its terminal grid instead of immediately, so the shell starts at the size that client shows. Only for clients that attach as a sized viewer; omitted starts the shell immediately at the default grid."`
	Title         string `json:"title,omitempty" description:"Tab title for the new shell, for a client that already shows its tab. Trimmed; omitted or empty numbers it after the existing shells (Terminal N)."`
	Cols          int    `json:"cols,omitempty" description:"Initial terminal columns. With rows, the shell starts immediately at this grid instead of waiting for the client to attach (startOnAttach is then ignored)."`
	Rows          int    `json:"rows,omitempty" description:"Initial terminal rows. See cols."`
	Agent         string `json:"agent,omitempty" description:"Coding agent (harness id, such as claude-code or codex) to start in the new shell once it reaches its first prompt. Quitting the agent leaves the shell open. Needs bash, zsh, sh or fish (on Windows: PowerShell, Command Prompt, bash or sh). Chat-only agents are refused."`
}

// UpdateShellTerminalRequest is the body of PATCH /api/v1/shell-terminals/{handleId}.
type UpdateShellTerminalRequest struct {
	Title string `json:"title" description:"New tab title for the shell terminal. Trimmed; must be non-empty."`
}

// ShellTerminalResponse is one standalone shell terminal. HandleID is what the
// client opens on the terminal mux, exactly as it would a session's pane.
type ShellTerminalResponse struct {
	HandleID   string `json:"handleId"`
	ProjectID  string `json:"projectId,omitempty"`
	SessionID  string `json:"sessionId,omitempty"`
	WorkingDir string `json:"workingDir"`
	Title      string `json:"title"`
	// TerminalTitle is present only when the running program's title should
	// label the tab instead of Title.
	TerminalTitle string     `json:"terminalTitle,omitempty"`
	CreatedAt     time.Time  `json:"createdAt"`
	EndedAt       *time.Time `json:"endedAt,omitempty" description:"When the shell's process was found gone. Present only for an ended shell, which can be reopened or closed but not attached."`
	ResumeHarness string     `json:"resumeHarness,omitempty" description:"For an ended shell, the coding agent that was running in it, which reopening with resumeAgent resumes."`
}

// ReopenShellTerminalRequest is the body of POST /api/v1/shell-terminals/{handleId}/reopen.
type ReopenShellTerminalRequest struct {
	Shell       string `json:"shell,omitempty" description:"Shell to launch, as for opening a shell terminal."`
	ResumeAgent bool   `json:"resumeAgent,omitempty" description:"Also resume the agent that was running in this terminal: the same conversation when it is known, otherwise its conversation picker. Nothing the old shell ran is replayed."`
	Cols        int    `json:"cols,omitempty" description:"Initial terminal columns, as for opening a shell terminal."`
	Rows        int    `json:"rows,omitempty" description:"Initial terminal rows. See cols."`
}

// ListShellTerminalsResponse is the body of GET /api/v1/shell-terminals.
type ListShellTerminalsResponse struct {
	ShellTerminals []ShellTerminalResponse `json:"shellTerminals"`
}

// ShellTerminalEnvelope is the { shellTerminal } response body for shell
// terminal mutations.
type ShellTerminalEnvelope struct {
	ShellTerminal ShellTerminalResponse `json:"shellTerminal"`
}

// TerminalShellResponse is one shell a new terminal can launch. ID is the
// value to send as a terminal's shell.
type TerminalShellResponse struct {
	ID   string `json:"id" description:"Value to send as a terminal's shell: auto, a Windows selector, or the executable path."`
	Name string `json:"name" description:"Display name, such as zsh or PowerShell."`
	Path string `json:"path,omitempty" description:"Executable path. Empty when the default shell cannot be resolved."`
}

// TerminalShellsResponse is the body of GET /api/v1/terminal-shells.
type TerminalShellsResponse struct {
	Default TerminalShellResponse   `json:"default" description:"The shell auto resolves to."`
	Shells  []TerminalShellResponse `json:"shells" description:"Installed shells, one per real binary."`
}

// TerminalShellCheckResponse reports whether a custom shell path can launch.
type TerminalShellCheckResponse struct {
	Executable bool   `json:"executable"`
	Path       string `json:"path,omitempty" description:"Resolved executable path when executable."`
	Message    string `json:"message,omitempty" description:"Why the path cannot launch."`
}

// ConnectorIDParam is the {connectorId} path parameter of the /connectors/{connectorId} routes.
type ConnectorIDParam struct {
	ConnectorID string `path:"connectorId" description:"Connector ID or key."`
}

// ConnectorRequest is the editable definition of a connector. A PATCH with only enabled turns it on or off.
type ConnectorRequest struct {
	Key       string            `json:"key,omitempty" maxLength:"32" description:"Short name that starts each tool name. Lowercase letters, digits, hyphens and underscores. Made from the name when empty."`
	Name      string            `json:"name,omitempty" maxLength:"64" description:"Display name."`
	PresetID  string            `json:"presetId,omitempty" description:"Catalog entry this connector came from."`
	Transport string            `json:"transport,omitempty" enum:"http,stdio" description:"http for a server URL, stdio for a local command."`
	URL       string            `json:"url,omitempty" maxLength:"2048" description:"Server URL. https, or http on this computer. A query value of *** keeps the stored value of that name."`
	Command   string            `json:"command,omitempty" description:"Local command. Loopback callers only."`
	Args      []string          `json:"args,omitempty" description:"Arguments of the local command."`
	Env       map[string]string `json:"env,omitempty" description:"Environment values of the local command. An empty value keeps the stored one."`
	Headers   map[string]string `json:"headers,omitempty" description:"Request headers of the server URL. An empty value keeps the stored one."`
	Auth      string            `json:"auth,omitempty" enum:"none,oauth,header" description:"Sign-in of a server URL."`
	ProjectID *string           `json:"projectId,omitempty" description:"Single project that gets the connector."`
	Enabled   *bool             `json:"enabled,omitempty" description:"Whether new sessions get the connector."`

	ProjectIDs         []string `json:"projectIds,omitempty" description:"Only these projects get the connector."`
	ExcludedProjectIDs []string `json:"excludedProjectIds,omitempty" description:"All projects except these get the connector, including future projects."`
}

// ConnectorStatusDetail names the failed step of the last test.
type ConnectorStatusDetail struct {
	Step  string `json:"step"`
	Error string `json:"error"`
}

// ConnectorResponse is one connector without its environment and header values. Arguments of a command are returned as stored.
type ConnectorResponse struct {
	ID           string                 `json:"id"`
	Key          string                 `json:"key" description:"Tool names start with this."`
	Name         string                 `json:"name"`
	PresetID     string                 `json:"presetId,omitempty"`
	Transport    string                 `json:"transport" enum:"http,stdio"`
	URL          string                 `json:"url,omitempty" description:"Server URL. Each value of its query string reads ***."`
	Command      string                 `json:"command,omitempty"`
	Args         []string               `json:"args"`
	EnvKeys      []string               `json:"envKeys" description:"Names of the stored environment values."`
	HeaderKeys   []string               `json:"headerKeys" description:"Names of the stored headers."`
	Auth         string                 `json:"auth" enum:"none,oauth,header"`
	SignedIn     bool                   `json:"signedIn" description:"Whether a sign-in token is stored."`
	ProjectID    *string                `json:"projectId,omitempty" description:"Single project that gets the connector."`
	Enabled      bool                   `json:"enabled"`
	Status       string                 `json:"status" enum:"unchecked,connected,needs_signin,unavailable"`
	StatusDetail *ConnectorStatusDetail `json:"statusDetail,omitempty"`
	Tools        []string               `json:"tools"`
	CheckedAt    *time.Time             `json:"checkedAt,omitempty"`
	CreatedAt    time.Time              `json:"createdAt"`
	UpdatedAt    time.Time              `json:"updatedAt"`

	ProjectIDs         []string `json:"projectIds,omitempty" description:"Only these projects get the connector."`
	ExcludedProjectIDs []string `json:"excludedProjectIds,omitempty" description:"All projects except these get the connector, including future projects."`
}

// ListConnectorsResponse is the body of GET /api/v1/connectors.
type ListConnectorsResponse struct {
	Connectors []ConnectorResponse `json:"connectors"`
}

// ConnectorEnvelope is the { connector } response body for connector reads and changes.
type ConnectorEnvelope struct {
	Connector ConnectorResponse `json:"connector"`
}

// ConnectorSignInResponse is the body of POST /api/v1/connectors/{connectorId}/connect.
type ConnectorSignInResponse struct {
	AuthorizationURL string            `json:"authorizationUrl,omitempty" description:"Page the user must open to approve. Absent when the server asks for no sign-in."`
	CallbackURL      string            `json:"callbackUrl" description:"Address the browser goes to after approval. It is on the machine that runs this daemon."`
	Connector        ConnectorResponse `json:"connector"`
}

// SessionConnectorResponse is one connector a session got when it started, with its use in that session.
type SessionConnectorResponse struct {
	Key       string `json:"key"`
	Name      string `json:"name"`
	Transport string `json:"transport,omitempty" enum:"http,stdio"`
	Auth      string `json:"auth,omitempty" enum:"none,oauth,header" description:"Sign-in of a server URL connector."`
	Status    string `json:"status" enum:"unchecked,connected,needs_signin,unavailable"`
	Enabled   bool   `json:"enabled"`
	Calls     int    `json:"calls" description:"Tool calls of this session to a server URL connector since the daemon started. Calls to a command connector do not pass through the daemon and are not counted."`
	LastTool  string `json:"lastTool,omitempty"`
	Origin    string `json:"origin,omitempty" description:"Scheme and host of a server URL connector."`
}

// ListSessionConnectorsResponse is the body of GET /api/v1/sessions/{sessionId}/connectors.
type ListSessionConnectorsResponse struct {
	Connectors []SessionConnectorResponse `json:"connectors"`
}

// ConnectorImportCandidateResponse is a tool server found in the configuration of another agent. Environment and header values never appear; arguments of a command are shown as written.
type ConnectorImportCandidateResponse struct {
	ID         string   `json:"id"`
	Agent      string   `json:"agent" description:"Claude Code, Codex or Cursor."`
	Source     string   `json:"source" description:"File that holds the definition."`
	Key        string   `json:"key"`
	Transport  string   `json:"transport" enum:"http,stdio"`
	URL        string   `json:"url,omitempty" description:"Server address. Each value of its query string reads ***."`
	Command    string   `json:"command,omitempty"`
	Args       []string `json:"args,omitempty"`
	EnvKeys    []string `json:"envKeys,omitempty"`
	HeaderKeys []string `json:"headerKeys,omitempty"`
	NeedsValue []string `json:"needsValue,omitempty" description:"Names whose value the user must type, because the file holds a variable or no value."`
	ProjectID  string   `json:"projectId,omitempty" description:"Project whose folder or settings hold the definition."`
	Exists     bool     `json:"exists" description:"A connector with this key exists."`
}

// ListConnectorImportCandidatesResponse is the body of GET /api/v1/connectors/import.
type ListConnectorImportCandidatesResponse struct {
	Candidates []ConnectorImportCandidateResponse `json:"candidates"`
}

// ImportConnectorsRequest is the body of POST /api/v1/connectors/import.
type ImportConnectorsRequest struct {
	IDs    []string                     `json:"ids" maxItems:"64" description:"Candidate IDs to add as connectors."`
	Values map[string]map[string]string `json:"values,omitempty" description:"Values the user typed, by candidate ID and then by name."`
}

// ConnectorProposalIDParam names a proposal.
type ConnectorProposalIDParam struct {
	ProposalID string `path:"proposalId"`
}

// ConnectorProposalRequest is the body of POST /api/v1/connectors/proposals. A proposal carries no value.
type ConnectorProposalRequest struct {
	SessionID  string   `json:"sessionId" description:"Session whose agent asks for the connector."`
	Key        string   `json:"key,omitempty"`
	Name       string   `json:"name,omitempty"`
	Transport  string   `json:"transport" enum:"http,stdio"`
	URL        string   `json:"url,omitempty"`
	Command    string   `json:"command,omitempty"`
	Args       []string `json:"args,omitempty"`
	EnvKeys    []string `json:"envKeys,omitempty" description:"Names of the environment values the user types on approval."`
	HeaderKeys []string `json:"headerKeys,omitempty" description:"Names of the headers the user types on approval."`
	Auth       string   `json:"auth,omitempty" enum:"none,oauth,header"`
	Reason     string   `json:"reason,omitempty" maxLength:"300" description:"Why the agent asks, shown to the user."`
}

// ConnectorProposalResponse is a connector an agent asked the user to add.
type ConnectorProposalResponse struct {
	ID           string    `json:"id"`
	SessionID    string    `json:"sessionId"`
	Key          string    `json:"key"`
	Name         string    `json:"name"`
	Transport    string    `json:"transport" enum:"http,stdio"`
	URL          string    `json:"url,omitempty"`
	Command      string    `json:"command,omitempty"`
	Args         []string  `json:"args"`
	EnvKeys      []string  `json:"envKeys"`
	HeaderKeys   []string  `json:"headerKeys"`
	Auth         string    `json:"auth" enum:"none,oauth,header"`
	ProjectID    *string   `json:"projectId,omitempty" description:"Project of the session that asked. Omitted for a session without a project."`
	Reason       string    `json:"reason,omitempty"`
	State        string    `json:"state" enum:"pending,approved,declined,expired"`
	ConnectorKey string    `json:"connectorKey,omitempty" description:"Key of the connector an approval added."`
	CreatedAt    time.Time `json:"createdAt"`
}

// ConnectorProposalEnvelope wraps one proposal.
type ConnectorProposalEnvelope struct {
	Proposal ConnectorProposalResponse `json:"proposal"`
}

// ListConnectorProposalsResponse is the body of GET /api/v1/sessions/{sessionId}/connectors/proposals.
type ListConnectorProposalsResponse struct {
	Proposals []ConnectorProposalResponse `json:"proposals"`
}

// ApproveConnectorProposalRequest is the body of POST /api/v1/connectors/proposals/{proposalId}/approve.
type ApproveConnectorProposalRequest struct {
	ProjectID *string           `json:"projectId,omitempty" description:"Replaces the project of the session that asked. An empty string means all projects."`
	Values    map[string]string `json:"values,omitempty" description:"What the user typed for each environment value and header the proposal names."`
}

// ApproveConnectorProposalResponse is the proposal after approval and the connector it added.
type ApproveConnectorProposalResponse struct {
	Proposal  ConnectorProposalResponse `json:"proposal"`
	Connector ConnectorResponse         `json:"connector"`
}

// FinishConnectorSignInRequest is the body of POST /api/v1/connectors/{connectorId}/connect/finish.
type FinishConnectorSignInRequest struct {
	CallbackURL string `json:"callbackUrl" maxLength:"16384" description:"Address the user's browser opened after approval, pasted as it is."`
}

// MarkAllNotificationsReadRequest is the optional body of
// POST /api/v1/notifications/read-all.
type MarkAllNotificationsReadRequest struct {
	IDs []string `json:"ids,omitempty" description:"Acknowledge exactly these notifications. Omit to acknowledge every unread notification; paginating clients should send the ids they actually rendered so later pages stay unread."`
}

// MarkAllNotificationsReadResponse is the body of POST /api/v1/notifications/read-all.
type MarkAllNotificationsReadResponse struct {
	Notifications []NotificationResponse `json:"notifications" description:"Deprecated compatibility field. Always empty so mark-all responses stay bounded."`
	UpdatedCount  int64                  `json:"updatedCount" description:"Number of notifications changed from unread to read."`
}

// ClearNotificationsResponse is the body of DELETE /api/v1/notifications.
type ClearNotificationsResponse struct {
	ClearedCount  int64  `json:"clearedCount" description:"Number of notifications deleted."`
	ClearID       string `json:"clearId" description:"Identifier shared with the ordered notification_cleared stream event."`
	ClearEpoch    string `json:"clearEpoch" description:"Daemon epoch for ordering notification clears across one daemon lifetime."`
	ClearSequence int64  `json:"clearSequence" description:"Monotonic notification-clear sequence within clearEpoch."`
}

// ImportStatusResponse is the body of GET /api/v1/import: whether a legacy AO
// install is available to import, and the root the daemon would read from.
type ImportStatusResponse struct {
	Available  bool   `json:"available"`
	LegacyRoot string `json:"legacyRoot"`
}

// ImportRunResponse is the body of POST /api/v1/import: the structured outcome
// of the import run (counts + notes), reused verbatim from the import engine.
type ImportRunResponse struct {
	Report legacyimport.Report `json:"report"`
}

// ListDirsQuery is the query string accepted by GET /api/v1/fs/dirs.
type ListDirsQuery struct {
	Path string `query:"path,omitempty" description:"Absolute directory on the daemon host to list. When omitted, the daemon user's home directory."`
}

// FSEntry is one directory in a /api/v1/fs/dirs listing.
type FSEntry struct {
	Name    string `json:"name" description:"Directory name."`
	Path    string `json:"path" description:"Absolute path of the directory on the daemon host."`
	GitRepo bool   `json:"gitRepo" description:"True when the directory carries a .git entry (clone or worktree checkout)."`
}

// ListDirsResponse is the body of GET /api/v1/fs/dirs.
type ListDirsResponse struct {
	Path      string    `json:"path" description:"Absolute path that was listed."`
	Parent    string    `json:"parent" description:"Absolute path of the listed directory's parent; equals path at the filesystem root."`
	Entries   []FSEntry `json:"entries" description:"Subdirectories, excluding dotted names."`
	Truncated bool      `json:"truncated,omitempty" description:"True when the listing hit the entry cap and more subdirectories exist."`
}

// DevImportProjectsRequest is the body of POST /api/v1/dev/import-projects.
type DevImportProjectsRequest struct {
	SourceDataDir string `json:"sourceDataDir" minLength:"1"`
	DryRun        bool   `json:"dryRun"`
}

// DevImportProjectsResponse is the body of POST /api/v1/dev/import-projects.
type DevImportProjectsResponse struct {
	Report devimport.Report `json:"report"`
}

// PRIDParam is the {id} path parameter shared by the /prs/{id} routes.
type PRIDParam struct {
	ID string `path:"id" description:"PR number."`
}

// MergePRRequest is the body of POST /api/v1/prs/{id}/merge.
type MergePRRequest struct {
	PRURL           string `json:"prUrl" minLength:"1"`
	ExpectedHeadSHA string `json:"expectedHeadSha" minLength:"40"`
	// Method is the merge strategy; squash when omitted.
	Method string `json:"method,omitempty" enum:"squash,merge,rebase"`
	// AllowNoChecks lets a PR that nothing checks merge, once the provider
	// confirms nothing has started checking its head for a couple of minutes.
	// Without it, a PR with no checks waits as it always has.
	AllowNoChecks bool `json:"allowNoChecks,omitempty"`
	// Admin merges now, as `gh pr merge --admin` does: it skips AO's readiness
	// guard and the merge queue and leaves the provider to decide whether this
	// account may bypass the branch's protection. The head pin still holds.
	Admin bool `json:"admin,omitempty"`
}

// MergePRResponse is the body of POST /api/v1/prs/{id}/merge (200). Where the
// base branch requires a merge queue the PR joins it instead of merging: State
// stays open and Queue is its place in the queue.
type MergePRResponse struct {
	OK             bool                      `json:"ok"`
	PRNumber       int                       `json:"prNumber"`
	Method         string                    `json:"method"`
	State          domain.PRState            `json:"state" enum:"merged,open"`
	StateChangedAt time.Time                 `json:"stateChangedAt"`
	Queue          *SessionPRMergeQueueEntry `json:"queue,omitempty"`
}

// DequeuePRRequest is the body of POST /api/v1/prs/{id}/dequeue.
type DequeuePRRequest struct {
	PRURL string `json:"prUrl" minLength:"1"`
}

// DequeuePRResponse is the body of POST /api/v1/prs/{id}/dequeue (200).
type DequeuePRResponse struct {
	OK        bool      `json:"ok"`
	PRNumber  int       `json:"prNumber"`
	ChangedAt time.Time `json:"changedAt"`
}

// ChangePRStateRequest is the body of POST /api/v1/prs/{id}/state.
type ChangePRStateRequest struct {
	PRURL  string `json:"prUrl" minLength:"1"`
	Action string `json:"action" enum:"close,reopen,ready,draft"`
}

// ChangePRStateResponse is the body of POST /api/v1/prs/{id}/state (200).
type ChangePRStateResponse struct {
	OK             bool           `json:"ok"`
	PRNumber       int            `json:"prNumber"`
	State          domain.PRState `json:"state" enum:"open,draft,closed"`
	StateChangedAt time.Time      `json:"stateChangedAt"`
}

// PRStackLayerResponse is one pull request of a stack.
type PRStackLayerResponse struct {
	Number         int            `json:"number"`
	Title          string         `json:"title"`
	URL            string         `json:"url"`
	State          domain.PRState `json:"state" enum:"draft,open,merged,closed"`
	HeadBranch     string         `json:"headBranch"`
	HeadSHA        string         `json:"headSha"`
	CI             string         `json:"ci,omitempty"`
	ReviewDecision string         `json:"reviewDecision,omitempty"`
	Mergeability   string         `json:"mergeability,omitempty"`
	// NoChecks says an unknown ci means nothing checks the layer's head, not
	// that its checks weren't read.
	NoChecks bool `json:"noChecks,omitempty"`
	// SessionID is the AO session tracking this layer, when one does.
	SessionID domain.SessionID `json:"sessionId,omitempty"`
	// BehindParent counts the commits of the open layer below that this layer
	// lacks: above zero, it needs rebasing onto that layer.
	BehindParent int `json:"behindParent,omitempty"`
}

// LoadPRDetailsRequest names the tracked PR whose details to read.
type LoadPRDetailsRequest struct {
	PRURL string `json:"prUrl"`
}

// PRStackResponse is a provider-native stack, bottom layer first.
type PRStackResponse struct {
	Number     int                    `json:"number"`
	URL        string                 `json:"url"`
	BaseBranch string                 `json:"baseBranch"`
	Open       bool                   `json:"open"`
	Layers     []PRStackLayerResponse `json:"layers"`
}

// PRStackParentResponse is the open pull request a PR could be stacked on.
type PRStackParentResponse struct {
	Number int    `json:"number"`
	URL    string `json:"url"`
}

// PRStackQuery is the query of GET /api/v1/prs/{id}/stack.
type PRStackQuery struct {
	PRURL string `query:"prUrl" required:"true" description:"The pull request's URL."`
}

// GetPRStackResponse is the body of GET and POST /api/v1/prs/{id}/stack. Neither
// field is set for a pull request with no stack and nothing to stack on.
type GetPRStackResponse struct {
	Stack  *PRStackResponse       `json:"stack,omitempty"`
	Parent *PRStackParentResponse `json:"parent,omitempty"`
}

// AddPRToStackRequest is the body of POST /api/v1/prs/{id}/stack.
type AddPRToStackRequest struct {
	PRURL string `json:"prUrl" minLength:"1"`
}

// PRStackHead pins one layer to the commit the user saw.
type PRStackHead struct {
	Number  int    `json:"number"`
	HeadSHA string `json:"headSha" minLength:"40"`
}

// MergePRStackRequest is the body of POST /api/v1/prs/{id}/stack/merge. It names
// every unmerged layer up to this pull request, so a change stops the merge.
type MergePRStackRequest struct {
	PRURL         string        `json:"prUrl" minLength:"1"`
	ExpectedHeads []PRStackHead `json:"expectedHeads" minItems:"1"`
	// Method is the merge strategy; squash when omitted.
	Method string `json:"method,omitempty" enum:"squash,merge,rebase"`
	// AllowNoChecks lets layers that nothing checks land, as MergePRRequest's does.
	AllowNoChecks bool `json:"allowNoChecks,omitempty"`
}

// MergePRStackResponse is the body of POST /api/v1/prs/{id}/stack/merge (200).
type MergePRStackResponse struct {
	OK       bool   `json:"ok"`
	PRNumber int    `json:"prNumber"`
	Numbers  []int  `json:"numbers"`
	Method   string `json:"method"`
	// Status says whether the layers landed, joined the merge queue, or are
	// still landing on the provider.
	Status         string    `json:"status" enum:"merged,enqueued,pending"`
	StateChangedAt time.Time `json:"stateChangedAt"`
}

// PostPRCommentRequest is the body of POST /api/v1/prs/{id}/comments. Without
// threadId it posts a top-level conversation comment; with it, a reply in that
// review thread.
//
// Attachments are the comment's files. Body links each one by its index, as
// "![shot.png](attachment:0)" or "[log.txt](attachment:1)", and every file
// must be linked. They are stored with the PR's provider only when the comment
// posts, and removed again if it fails; on GitHub that is a commit under
// refs/ao/attachments/ in the PR's repository, which needs write access.
type PostPRCommentRequest struct {
	PRURL       string                `json:"prUrl" minLength:"1"`
	Body        string                `json:"body" minLength:"1"`
	ThreadID    string                `json:"threadId,omitempty"`
	Attachments []PRCommentAttachment `json:"attachments,omitempty" maxItems:"10"`
}

// PRCommentAttachment is one file of a PR comment. Data is the file's bytes,
// standard base64-encoded without a "data:" prefix, at most 10 MiB decoded and
// 25 MiB for all of a comment's files. Allowed types are PNG, JPEG, GIF, WebP,
// MP4, QuickTime, WebM, PDF, plain text/log, JSON, CSV, and ZIP; the declared
// type, the name's extension, and the file's content must agree. An empty or
// application/octet-stream contentType is taken from the extension.
type PRCommentAttachment struct {
	Name        string `json:"name" minLength:"1"`
	ContentType string `json:"contentType"`
	Data        string `json:"data" minLength:"1"`
}

// PostPRCommentResponse is the body of POST /api/v1/prs/{id}/comments (200).
type PostPRCommentResponse struct {
	OK        bool      `json:"ok"`
	ID        string    `json:"id"`
	URL       string    `json:"url"`
	CreatedAt time.Time `json:"createdAt"`
}

// PRMergeAccessQuery is the query of GET /api/v1/prs/{id}/merge-access.
type PRMergeAccessQuery struct {
	PRURL string `query:"prUrl" required:"true" description:"The pull request's URL."`
}

// PRMergeAccessResponse is the body of GET /api/v1/prs/{id}/merge-access
// (200): whether the signed-in account may merge the PR past its branch's
// rules (an admin merge). False when the provider can't tell.
type PRMergeAccessResponse struct {
	CanMergeAsAdmin bool `json:"canMergeAsAdmin"`
}

// PRAttachmentAccessQuery is the query of GET /api/v1/prs/{id}/attachment-access.
type PRAttachmentAccessQuery struct {
	PRURL string `query:"prUrl" required:"true" description:"The pull request's URL."`
}

// PRAttachmentAccessResponse is the body of GET
// /api/v1/prs/{id}/attachment-access (200): whether files can be attached to
// the PR's comments, and where they would be stored (on GitHub, the PR's
// repository). Reason says why not when allowed is false.
type PRAttachmentAccessResponse struct {
	Allowed  bool   `json:"allowed"`
	Location string `json:"location,omitempty"`
	Reason   string `json:"reason,omitempty" enum:"no_write_access,unsupported"`
}

// ResolveCommentsRequest is the optional body of POST /api/v1/prs/{id}/resolve-comments.
type ResolveCommentsRequest struct {
	// CommentIDs accepts provider comment ids and review thread ids. Comment
	// ids are mapped to their owning thread before resolving.
	CommentIDs []string `json:"commentIds,omitempty"`
}

// ResolveCommentsResponse is the body of POST /api/v1/prs/{id}/resolve-comments (200).
type ResolveCommentsResponse struct {
	OK       bool `json:"ok"`
	Resolved int  `json:"resolved"`
}

// EndpointsResponse is the body of GET /api/v1/endpoints. The phone re-reads
// it after every successful connect, so a rotated tunnel hostname or a changed
// LAN address is picked up without re-pairing.
type EndpointsResponse struct {
	Endpoints []mobilebridge.Endpoint `json:"endpoints"`
}

// IdentityResponse is the body of the unauthenticated GET /api/v1/identity
// probe. It is deliberately minimal: the route is reachable without the
// connection password, so it must carry nothing but an opaque host id and the
// mobile contract version.
type IdentityResponse struct {
	HostID     string `json:"hostId"`
	APIVersion int    `json:"apiVersion"`
}

// RemoteHostUpdateResponse is the body of GET and POST /api/v1/remote-host/update.
// Supported is false for a host that cannot be updated from another computer.
// Method says how a supported host updates: its self-hosted service, or the
// desktop app on it, which closes and relaunches. Version is empty for an
// unversioned build.
type RemoteHostUpdateResponse struct {
	Version   string `json:"version"`
	Supported bool   `json:"supported"`
	Method    string `json:"method,omitempty" enum:"service,app"`
	State     string `json:"state" enum:"idle,updating,failed"`
	Error     string `json:"error,omitempty"`
}

// RemoteHostUpdateRequest is the optional body of POST /api/v1/remote-host/update.
// Version is the release the caller confirmed. A host that runs the desktop
// app installs only that version; a self-hosted host ignores it.
type RemoteHostUpdateRequest struct {
	Version string `json:"version,omitempty"`
}

// RemoteHostUpdateCheckResponse is the body of POST /api/v1/remote-host/update/check:
// the version a host that runs the desktop app installs next.
type RemoteHostUpdateCheckResponse struct {
	Version string `json:"version"`
}

// TelemetryIdentityResponse is the body of GET /api/v1/telemetry/identity. A
// phone paired to this desktop identifies only a signed-in AO Cloud user ID.
// Without one, DistinctID is the desktop install ID and stays anonymous. The
// phone honors OptedOut. This response carries no email. DaemonVersion is the
// daemon's release (the same value its own Sentry events use), sent even when
// opted out so the phone can tell which daemon a failure came from.
type TelemetryIdentityResponse struct {
	DistinctID       string `json:"distinctId"`
	InstallID        string `json:"installId,omitempty"`
	CloudUserID      string `json:"cloudUserId,omitempty"`
	IsSignedIn       *bool  `json:"isSignedIn,omitempty"`
	GitHubLogin      string `json:"githubLogin,omitempty"`
	OptedOut         bool   `json:"optedOut"`
	LifetimeSessions *int64 `json:"lifetimeSessions,omitempty"`
	// LifetimeWorkSessions counts worker and standalone sessions ever started,
	// orchestrators excluded. Absent when opted out or unreadable.
	LifetimeWorkSessions *int64 `json:"lifetimeWorkSessions,omitempty"`
	DaemonVersion        string `json:"daemonVersion,omitempty"`
}

// LinkPreviewQuery selects the external page to unfurl.
type LinkPreviewQuery struct {
	URL string `query:"url" description:"Absolute http(s) URL of the page to preview."`
}

// LinkPreviewResponse is the body of GET /api/v1/link-preview (200). Only URL
// is guaranteed; every other field is omitted when the page does not provide
// it, so the renderer renders whatever subset arrived.
type LinkPreviewResponse struct {
	URL         string `json:"url"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	ImageURL    string `json:"imageUrl,omitempty"`
	SiteName    string `json:"siteName,omitempty"`
	FaviconURL  string `json:"faviconUrl,omitempty"`
	// FaviconDarkURL is the page's icon for a dark color scheme, when it names one.
	FaviconDarkURL string `json:"faviconDarkUrl,omitempty"`
}

// PRPreviewQuery selects the GitHub pull request to preview.
type PRPreviewQuery struct {
	URL string `query:"url" description:"A github.com pull request URL."`
}

// PRPreviewResponse is the body of GET /api/v1/pr-preview (200): the state and
// summary of any GitHub pull request a chat links to, read through the
// daemon's GitHub account.
type PRPreviewResponse struct {
	URL    string `json:"url"`
	Repo   string `json:"repo" description:"owner/name"`
	Number int    `json:"number"`
	Title  string `json:"title"`
	State  string `json:"state" enum:"open,draft,merged,closed"`
	// Checks is omitted when the pull request has no checks.
	Checks       string `json:"checks,omitempty" enum:"passing,failing,pending"`
	Author       string `json:"author,omitempty"`
	SourceBranch string `json:"sourceBranch,omitempty"`
	TargetBranch string `json:"targetBranch,omitempty"`
	Additions    int    `json:"additions"`
	Deletions    int    `json:"deletions"`
	ChangedFiles int    `json:"changedFiles"`
	// StateChangedAt is when it merged or closed, else when it was opened.
	StateChangedAt *time.Time `json:"stateChangedAt,omitempty"`
}

// MobileStatusResponse is the body of the Connect Mobile status/enable/disable/
// regenerate endpoints. Password is populated only transiently, on enable and
// regenerate responses (empty otherwise) — it is never persisted in plaintext.
type MobileStatusResponse struct {
	Enabled bool `json:"enabled"`
	// AccountLinked means an AO account holds this machine's account token,
	// whether or not it still lists the machine. Signing in links only a
	// machine no account holds, so it never moves one to another account or
	// lists one again that its account removed.
	AccountLinked bool `json:"accountLinked"`
	// AccountOwner is the AO account ID that holds the account token, when
	// the device that linked the machine said which account it was. A
	// signed-in desktop compares it with its own account: one that lists
	// this machine while another account holds the token lists a credential
	// the machine no longer accepts, so its devices see the machine offline.
	AccountOwner string `json:"accountOwner,omitempty"`
	// AccountLinkRefused means AO Cloud refused the machine's last address
	// publish under its current account token: no account lists the link, or
	// AO Cloud does not accept its credential. Either way the account's
	// devices may not list the machine, and linking again repairs both.
	AccountLinkRefused  bool `json:"accountLinkRefused"`
	BrowserRemoteAccess bool `json:"browserRemoteAccess"`
	// LoopbackOnly means direct LAN/Tailscale addresses are not listening.
	LoopbackOnly bool `json:"loopbackOnly"`
	// NoPublicTunnel means the user disabled the managed public connector.
	NoPublicTunnel bool `json:"noPublicTunnel"`
	UseTailscale   bool `json:"useTailscale"`
	// Endpoints is every way the phone can reach this daemon, in the client's
	// preference order. The phone races them; Host/TailscaleHost below are the
	// head of each kind, kept for the existing renderer.
	Endpoints []mobilebridge.Endpoint `json:"endpoints"`
	// HostID is this machine's stable identity, echoed into the pairing code.
	// The phone checks every endpoint it races against this value.
	HostID string `json:"hostId"`
	// Tunnel is the managed remote-access connector's state, so the desktop can
	// show progress during the tens of seconds before it is advertisable.
	Tunnel mobilebridge.TunnelStatus `json:"tunnel"`
	Host   string                    `json:"host"`
	// TailscaleHost is this machine's 100.64.0.0/10 Tailscale address, or "" when
	// Tailscale is not up. The renderer encodes it into the pairing QR when the
	// user selects the Tailscale tab, and shows a hint instead when it is empty.
	TailscaleHost            string              `json:"tailscaleHost"`
	Port                     int                 `json:"port"`
	Password                 string              `json:"password"`
	Warning                  string              `json:"warning"`
	SecurePairing            SecurePairingStatus `json:"securePairing"`
	KeepAwake                KeepAwakeStatus     `json:"keepAwake"`
	RequireDeviceCredentials bool                `json:"requireDeviceCredentials"`
	ViewOnly                 bool                `json:"viewOnly"`
	PasswordLastUsedAt       *time.Time          `json:"passwordLastUsedAt,omitempty"`
}

// PairingCodeResponse is a one-time pairing code.
type PairingCodeResponse struct {
	Code      string    `json:"code"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// PairDeviceRequest names the device being paired. Both fields are optional.
type PairDeviceRequest struct {
	Name     string `json:"name,omitempty" description:"Name shown in the host's device list."`
	Platform string `json:"platform,omitempty" description:"The device's platform, such as ios, android, darwin, win32 or linux."`
}

// PairDeviceResponse carries the device's own token, which is shown once.
type PairDeviceResponse struct {
	HostID   string `json:"hostId"`
	DeviceID string `json:"deviceId"`
	Token    string `json:"token"`
	// Credential is what the device presented. Only the password stays usable as a fallback.
	Credential string `json:"credential" enum:"pairing-code,password"`
}

// SetRequireDeviceCredentialsRequest turns the pairing password off or on.
type SetRequireDeviceCredentialsRequest struct {
	Enabled bool `json:"enabled"`
}

// SetViewOnlyRequest gives the account's devices view only or full access.
type SetViewOnlyRequest struct {
	Enabled bool `json:"enabled"`
}

// KeepAwakeStatus describes the macOS-only option that stops the machine from
// idle-sleeping while Connect Mobile is on, so a paired phone stays connected.
type KeepAwakeStatus struct {
	Supported    bool   `json:"supported"`  // this platform can hold the machine awake (macOS)
	Enabled      bool   `json:"enabled"`    // the user turned the option on
	Active       bool   `json:"active"`     // the sleep assertion is currently held
	HasBattery   bool   `json:"hasBattery"` // this machine has an internal battery
	LidClosed    bool   `json:"lidClosed,omitempty"`
	LidSupported bool   `json:"lidSupported,omitempty"`
	LidActive    bool   `json:"lidActive,omitempty"` // native control armed for this daemon's live lease
	LidReason    string `json:"lidReason,omitempty"`
}

// SetKeepAwakeRequest is the body of POST /api/v1/mobile/keep-awake.
type SetKeepAwakeRequest struct {
	Enabled   bool  `json:"enabled"`
	LidClosed *bool `json:"lidClosed,omitempty"`
}

// SetBrowserRemoteAccessRequest is the body of
// POST /api/v1/mobile/browser-control.
type SetBrowserRemoteAccessRequest struct {
	Enabled bool `json:"enabled"`
}

// SecurePairingStatus describes the optional TLS-over-Tailscale pairing mode,
// in which `tailscale serve` fronts the bridge with a real certificate so iOS
// can pair by scanning (App Transport Security blocks cleartext to Tailscale's
// 100.64.0.0/10 range).
type SecurePairingStatus struct {
	Enabled   bool   `json:"enabled"`   // the user turned the mode on
	Available bool   `json:"available"` // CLI present, MagicDNS name known, certs enabled
	Active    bool   `json:"active"`    // proxy verified pointing at the live bridge port
	Host      string `json:"host"`      // MagicDNS name; "" when unknown
	Port      int    `json:"port"`      // 443 when active, else 0
	// Reason is a fixed enum the renderer maps to localized setup steps:
	// not_installed, not_running, no_magicdns, no_certs, serve_failed,
	// port_mismatch, clear_failed, checking, unreachable.
	// Empty when Available. Never a raw error string — those are untranslated
	// and can leak paths.
	Reason string `json:"reason"`
}

// SetUseTailscaleRequest is the body of POST /api/v1/mobile/tailscale.
type SetUseTailscaleRequest struct {
	Enabled *bool `json:"enabled"`
}

// SetSecurePairingRequest is the body of POST /api/v1/mobile/secure-pairing.
type SetSecurePairingRequest struct {
	Enabled bool `json:"enabled"`
}

// PushPairingIDParam is the {id} path parameter for the unpair route. It accepts
// either the phone's install ID or, from builds that predate install IDs, its
// push token.
type PushPairingIDParam struct {
	ID string `path:"id" description:"The phone's install id, or its push token for older builds."`
}

// PushDeviceTokenParam is the {token} path parameter for push-device routes.
type PushDeviceTokenParam struct {
	Token string `path:"token" description:"Expo push token (URL-encoded) identifying the device."`
}

// RegisterPushDeviceRequest is the body of POST /api/v1/push/devices. The phone
// sends its Expo push token plus a bit of descriptive metadata; the daemon keys
// the registry on the install ID (the token is an attribute and is now optional)
// and re-registering is an idempotent upsert.
type RegisterPushDeviceRequest struct {
	// Optional so the published contract matches what the daemon actually
	// accepts: app builds predating install IDs send none, and the handler
	// synthesizes a legacy one rather than rejecting them. Marking it required
	// would generate clients unable to express a request the server handles.
	InstallID string `json:"installId,omitempty" description:"Stable per-install device id, keying the registry so a rotated push token updates the same row. Optional: older app builds omit it and the daemon synthesizes one."`
	// Optional: a row represents a paired phone, not a push registration. Omitted
	// (or empty) when the phone is only announcing its identity — permission not
	// yet granted, or a build that can't mint a token. When present it must still
	// be a well-formed Expo push token.
	Token      string `json:"token,omitempty" description:"Expo push token, e.g. ExponentPushToken[...]. Optional: omitted when the phone has no push token yet."`
	Platform   string `json:"platform,omitempty" enum:"ios,android" description:"Device platform."`
	DeviceName string `json:"deviceName,omitempty" description:"Human-friendly device label."`
	HostName   string `json:"hostName,omitempty" description:"This phone's label for the host; shown in OS push notifications."`
	OnlyHost   bool   `json:"onlyHost,omitempty" description:"This phone is paired with no other host, so its push notifications leave the host's name out."`
	// Optional so a tokenless identity announce, and builds without the phone's
	// notification settings, leave the stored choice alone.
	Notifications *PushDeviceNotifications `json:"notifications,omitempty" description:"Which of this daemon's notifications the phone wants pushed, from the phone's own settings. Omitted: the choice the phone last sent stands (every notification for a phone that never sent one). The choice is kept with the installId: a registration without one is matched only by its token, so after the token rotates it starts again from every notification."`
}

// PushDeviceNotifications is which of a daemon's notifications a phone wants pushed.
type PushDeviceNotifications struct {
	Enabled    bool     `json:"enabled" description:"False when the phone has muted this machine: none of its notifications are pushed."`
	MutedKinds []string `json:"mutedKinds,omitempty" maxItems:"32" itemMinLength:"1" itemMaxLength:"64" description:"Notification kinds the phone does not want pushed, such as pr_merged or other. Unknown kinds are ignored. At most 32, each at most 64 characters."`

	enabledPresent bool
}

// UnmarshalJSON tells an omitted or null enabled from an explicit false, which
// stops every push from this machine.
func (n *PushDeviceNotifications) UnmarshalJSON(data []byte) error {
	var wire struct {
		Enabled    *bool    `json:"enabled"`
		MutedKinds []string `json:"mutedKinds"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	n.Enabled = wire.Enabled != nil && *wire.Enabled
	n.enabledPresent = wire.Enabled != nil
	n.MutedKinds = wire.MutedKinds
	return nil
}

// PushDeviceResponse is the stored view of a registered push device.
type PushDeviceResponse struct {
	Token      string    `json:"token,omitempty"`
	Platform   string    `json:"platform,omitempty"`
	DeviceName string    `json:"deviceName,omitempty"`
	CreatedAt  time.Time `json:"createdAt"`
	LastSeenAt time.Time `json:"lastSeenAt"`
}

// PushDeviceEnvelope is the { device } response body for a registered push device.
type PushDeviceEnvelope struct {
	Device PushDeviceResponse `json:"device"`
}

// UnregisterPushDeviceResponse is the body of DELETE /api/v1/push/devices/{token} (200).
type UnregisterPushDeviceResponse struct {
	Token   string `json:"token"`
	Deleted bool   `json:"deleted"`
}

/* ---- chat conversations ------------------------------------------------ */

// ConversationPromptSuggestionRequest identifies the latest completed turn.
type ConversationPromptSuggestionRequest struct {
	TurnID string `json:"turnId"`
}

// ConversationPromptSuggestionResponse offers one optional next human message.
type ConversationPromptSuggestionResponse struct {
	TurnID string `json:"turnId"`
	// Empty when there is no useful suggestion.
	Prompt string `json:"prompt"`
}

// SetChatViewRequest renews or releases one renderer's Chat view lease.
type SetChatViewRequest struct {
	ViewID        string `json:"viewId"`
	Active        bool   `json:"active"`
	activePresent bool
}

// UnmarshalJSON distinguishes an omitted active value from an explicit false
// while keeping the generated API schema non-nullable.
func (r *SetChatViewRequest) UnmarshalJSON(data []byte) error {
	var wire struct {
		ViewID string `json:"viewId"`
		Active *bool  `json:"active"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	r.ViewID = wire.ViewID
	r.Active = wire.Active != nil && *wire.Active
	r.activePresent = wire.Active != nil
	return nil
}

// SendConversationMessageRequest is a message for a Chat session's agent.
type SendConversationMessageRequest struct {
	Text string `json:"text"`
	// ClientMessageID makes delivery idempotent. A retry carrying the same value
	// must not produce a second provider turn.
	ClientMessageID string                                `json:"clientMessageId,omitempty"`
	Attachments     []ConversationImageContentRequest     `json:"attachments,omitempty"`
	Resources       []ConversationResourceContentRequest  `json:"resources,omitempty"`
	Excerpts        []ConversationExcerptReferenceRequest `json:"excerpts,omitempty"`
	FileReferences  []ConversationFileReferenceRequest    `json:"fileReferences,omitempty"`
	// Continuation marks the user's request to continue an interrupted task.
	Continuation bool `json:"continuation,omitempty"`
	// BotMentions are the other orchestrators picked in the composer. The message
	// is also sent to each. Only a picked mention goes here, never text naming one.
	BotMentions []ConversationBotMentionRequest `json:"botMentions,omitempty" maxItems:"5"`
}

// ConversationBotMentionRequest names one mentioned orchestrator by its project.
type ConversationBotMentionRequest struct {
	ProjectID domain.ProjectID `json:"projectId"`
	// Name is what the composer showed, used to say which orchestrator was removed.
	Name string `json:"name,omitempty"`
	// Host is the name of the user's other machine the orchestrator runs on.
	// The desktop delivers to it; the daemon only tells this chat's orchestrator.
	Host           string           `json:"host,omitempty" maxLength:"200"`
	CloudOrgID     string           `json:"cloudOrgId,omitempty"`
	CloudSessionID domain.SessionID `json:"cloudSessionId,omitempty"`
}

// ListCloudBotMentionsResponse lists the mentions of orchestrators in Cloud that still wait for an answer.
type ListCloudBotMentionsResponse struct {
	Mentions []CloudBotMentionView `json:"mentions"`
}

// CloudBotMentionView is one of them.
type CloudBotMentionView struct {
	SessionID       domain.SessionID `json:"sessionId"`
	ClientMessageID string           `json:"clientMessageId"`
	ProjectID       domain.ProjectID `json:"projectId"`
	CloudOrgID      string           `json:"cloudOrgId"`
	CloudSessionID  domain.SessionID `json:"cloudSessionId"`
	Sequence        int64            `json:"sequence"`
	CreatedAt       time.Time        `json:"createdAt"`
}

// RecordCloudBotMentionRequest is what became of a message sent to an orchestrator in Cloud.
type RecordCloudBotMentionRequest struct {
	SessionID       domain.SessionID      `json:"sessionId"`
	ClientMessageID string                `json:"clientMessageId"`
	ProjectID       domain.ProjectID      `json:"projectId"`
	Status          domain.BotReplyStatus `json:"status" enum:"working,needs_input,answered,failed"`
	Reason          domain.BotReplyReason `json:"reason,omitempty" enum:"not_delivered,unconfirmed"`
	Text            string                `json:"text,omitempty"`
	Sequence        int64                 `json:"sequence,omitempty"`
}

// ResolveFileReferenceResponse describes the current availability of captured source.
type ResolveFileReferenceResponse sessionsvc.FileReferenceResolution

// ConversationFileReferenceRequest carries bounded, user-supplied captured code.
type ConversationFileReferenceRequest ports.ChatFileReference

// ConversationExcerptReferenceRequest attaches a captured snapshot, or a legacy
// verified transcript reference, to the next message.
type ConversationExcerptReferenceRequest struct {
	Snapshot       *domain.ChatExcerptSnapshot `json:"snapshot,omitempty"`
	ID             string                      `json:"id,omitempty"`
	Order          int64                       `json:"order,omitempty"`
	ConversationID string                      `json:"conversationId"`
	MessageID      string                      `json:"messageId"`
	Revision       int64                       `json:"revision"`
	Text           string                      `json:"text"`
	Comment        string                      `json:"comment,omitempty" maxLength:"4096"`
}

// ProviderSwitchRequest switches an idle session to another provider. See
// domain.ProviderSwitchRequest for what each field starts the target with.
type ProviderSwitchRequest struct {
	TargetHarness     string `json:"targetHarness"`
	IdempotencyKey    string `json:"idempotencyKey,omitempty"`
	Model             string `json:"model,omitempty" maxLength:"200"`
	Effort            string `json:"effort,omitempty" maxLength:"64"`
	FastMode          bool   `json:"fastMode,omitempty"`
	Ultracode         bool   `json:"ultracode,omitempty"`
	AutoCompactWindow string `json:"autoCompactWindow,omitempty" enum:"200k,500k,1m,off"`
	// PermissionMode is the mode picked for the new agent; empty keeps the chat's.
	PermissionMode string `json:"permissionMode,omitempty" enum:"default,accept-edits,auto,bypass-permissions"`
	Force          bool   `json:"force,omitempty"`
	// QueueWhenBusy queues Message when the agent is still working instead of
	// refusing the switch. The switch runs when the message's turn comes, after
	// the messages queued ahead of it. The response then sets SwitchPending and
	// names the agent still running in State.
	QueueWhenBusy bool `json:"queueWhenBusy,omitempty"`
	// ResumeTurnID is the usage-limited turn being resumed on the new agent. The
	// handoff note hands its request over, which a failed turn's is otherwise left
	// out of. It must still be the chat's latest turn, or the switch is refused.
	ResumeTurnID string `json:"resumeTurnId,omitempty" maxLength:"200"`
	// ResumeUsageLimit is ResumeTurnID for a caller that does not read the chat:
	// it resumes the chat's latest request, or refuses the switch when that one
	// did not stop at a usage limit. Message does not go with it. For the agent already
	// running, Model, Effort and PermissionMode change and the request runs again as
	// one step, or nothing changes.
	ResumeUsageLimit bool `json:"resumeUsageLimit,omitempty"`
	// Message is sent to the new agent as its first turn once the switch
	// completes, in the same request. Attachments are sent separately.
	Message *SendConversationMessageRequest `json:"message,omitempty"`
}

// ProviderSwitchResponse reports a completed switch, and the send of a message
// that came with it.
type ProviderSwitchResponse struct {
	Status                  string                           `json:"status"`
	Message                 *SendConversationMessageResponse `json:"message,omitempty"`
	State                   *domain.ProviderSwitchState      `json:"state,omitempty"`
	StoppedTurn             bool                             `json:"stoppedTurn,omitempty"`
	CancelledQueuedMessages int                              `json:"cancelledQueuedMessages,omitempty"`
	FailedPendingApprovals  bool                             `json:"failedPendingApprovals,omitempty"`
	SettingsUpdated         bool                             `json:"settingsUpdated,omitempty"`
	// Resumed says the usage-limited request runs again on the agent already running.
	Resumed  bool     `json:"resumed,omitempty"`
	Warnings []string `json:"warnings,omitempty"`
	// SwitchPending says Message is queued behind the agent still working and the
	// switch has not run yet. A retry of that message says so too.
	SwitchPending bool `json:"switchPending,omitempty"`
}

// SwitchAndContinueConfigOptionRequest sets one provider-owned config option
// during an explicit switch-and-continue action.
type SwitchAndContinueConfigOptionRequest struct {
	Value   string `json:"value,omitempty"`
	Enabled *bool  `json:"enabled,omitempty"`
}

// SwitchAndContinueConversationRequest switches the active model, settings, or
// agent mid-turn and continues the interrupted task without discarding queued messages.
type SwitchAndContinueConversationRequest struct {
	ExpectedTurnID    string                                          `json:"expectedTurnId" minLength:"1"`
	IdempotencyKey    string                                          `json:"idempotencyKey" minLength:"1" maxLength:"200"`
	TargetHarness     string                                          `json:"targetHarness,omitempty" maxLength:"64"`
	Model             string                                          `json:"model,omitempty" maxLength:"200"`
	ReasoningEffort   string                                          `json:"reasoningEffort,omitempty" maxLength:"64"`
	FastMode          *bool                                           `json:"fastMode,omitempty"`
	PlanMode          *bool                                           `json:"planMode,omitempty"`
	PermissionMode    string                                          `json:"permissionMode,omitempty" enum:"default,accept-edits,auto,bypass-permissions"`
	Ultracode         bool                                            `json:"ultracode,omitempty"`
	AutoCompactWindow string                                          `json:"autoCompactWindow,omitempty" enum:"200k,500k,1m,off"`
	ConfigOptions     map[string]SwitchAndContinueConfigOptionRequest `json:"configOptions,omitempty"`
}

// SwitchAndContinueConversationResponse describes the applied settings and any
// continuation turn dispatched ahead of preserved queued messages.
type SwitchAndContinueConversationResponse struct {
	Status               string                             `json:"status"`
	Harness              string                             `json:"harness"`
	Outcome              string                             `json:"outcome" enum:"switched_and_continued,switched_without_continuation,already_completed,continuation_failed"`
	AlreadyApplied       bool                               `json:"alreadyApplied,omitempty"`
	Continued            bool                               `json:"continued"`
	PreservedQueuedCount int                                `json:"preservedQueuedCount"`
	Turn                 *SendConversationMessageResponse   `json:"turn,omitempty"`
	Settings             ConversationTurnSettingsPayload    `json:"settings"`
	ConfigOptions        []ConversationConfigOptionResponse `json:"configOptions,omitempty"`
	Warnings             []string                           `json:"warnings,omitempty"`
}

// SessionHistoryQuery pages GET /api/v1/sessions/{sessionId}/history.
type SessionHistoryQuery struct {
	Offset int `query:"offset,omitempty" minimum:"0" description:"Number of newest turns to skip."`
	Limit  int `query:"limit,omitempty" minimum:"1" maximum:"50" description:"Maximum turns to return. Defaults to 10."`
}

// SessionHistoryResponse is one page of a session's turns, newest first.
type SessionHistoryResponse struct {
	Turns  []domain.HandoffTurn `json:"turns"`
	Total  int                  `json:"total"`
	Offset int                  `json:"offset"`
}

// SubagentResultQuery names who reads a subagent's result.
type SubagentResultQuery struct {
	CallerSessionID string `query:"callerSessionId,omitempty" description:"The session reading it. When that is the one that started the subagent, the result is not delivered to it again."`
}

// SubagentResultResponse is what a subagent has to show for its newest turn.
type SubagentResultResponse struct {
	SessionID string `json:"sessionId"`
	State     string `json:"state" enum:"working,needs_input,done,stopped,failed"`
	// Result is its final message, why it failed, or what it asks.
	Result string `json:"result,omitempty"`
	// Delivered says the session that started it already had the result.
	Delivered bool `json:"delivered,omitempty"`
}

// ConversationImageContentRequest is a native raster image prompt block.
type ConversationImageContentRequest struct {
	MIMEType string `json:"mimeType"`
	Data     string `json:"data"`
}

// EditQueuedConversationMessageRequest changes an undispatched prompt. Omitted
// retainedContent preserves the stored blocks; an empty list removes attachments.
type EditQueuedConversationMessageRequest struct {
	// Stable retry key for this exact edit, including its attachments.
	ClientMessageID string                            `json:"clientMessageId,omitempty"`
	Text            string                            `json:"text"`
	Attachments     []ConversationImageContentRequest `json:"attachments,omitempty"`
	// Indices in the message's public content summary, in their original order.
	RetainedContent *[]int `json:"retainedContent,omitempty"`
	// Reject a stale editor before interpreting attachment indices.
	ExpectedRevision *int64 `json:"expectedRevision,omitempty"`
}

// ConversationResourceContentRequest is a resource link, or embedded text when
// Text is present and the provider negotiated embedded context.
type ConversationResourceContentRequest struct {
	URI      string  `json:"uri"`
	Name     string  `json:"name"`
	MIMEType string  `json:"mimeType,omitempty"`
	Text     *string `json:"text,omitempty"`
}

// SendConversationMessageResponse reports what the send did.
type SendConversationMessageResponse struct {
	TurnID         string `json:"turnId,omitempty"`
	ProviderTurnID string `json:"providerTurnId,omitempty"`
	// State is `running` when the agent picked the message up immediately and
	// `queued` when it arrived mid-turn and will be sent once the turn ends. A
	// client that only reads turnId cannot tell those apart, and "accepted" is not
	// the same claim as "delivered".
	State domain.TurnState `json:"state,omitempty" enum:"queued,running,completed,recovered,interrupted,failed"`
	// Duplicate is true when this client message id was already delivered, so a
	// retrying client can stop instead of assuming a new turn began.
	Duplicate bool `json:"duplicate"`
}

// SteerConversationRequest is guidance for a turn that is already running.
type SteerConversationRequest struct {
	// Text is the correction to hand the agent mid-turn.
	Text string `json:"text"`
	// SenderSessionID identifies the AO session that authored an automation steer.
	// It is optional so older callers and in-app human steering remain unchanged.
	SenderSessionID string             `json:"senderSessionId,omitempty"`
	SenderName      string             `json:"senderName,omitempty" maxLength:"60"`
	SenderHost      *MessageSenderHost `json:"senderHost,omitempty"`
	// Attachments are native image prompt blocks delivered with the correction.
	Attachments []ConversationImageContentRequest `json:"attachments,omitempty"`
	// Excerpts are chat selections the correction replies to, verified as on a send.
	Excerpts []ConversationExcerptReferenceRequest `json:"excerpts,omitempty"`
	// ClientMessageID makes a retry idempotent at AO's durable daemon boundary. The
	// provider does not promise to honor this handle, so AO reserves it before I/O
	// and replays only a known result on every later request.
	ClientMessageID string `json:"clientMessageId,omitempty"`
	// RecoverOnly reads the saved result for ClientMessageID without contacting the
	// provider. Native image bytes need not be resent after a renderer restart.
	RecoverOnly bool `json:"recoverOnly,omitempty"`
}

// SteerConversationResponse reports the turn the guidance joined.
type SteerConversationResponse struct {
	// ProviderTurnID is the turn that absorbed it. Against Codex this is the turn
	// that was already running — steering does not open a new one — so a client
	// matches it against the turn it is already rendering.
	ProviderTurnID string `json:"providerTurnId"`
	// ActivityID is the timeline row recording the guidance, so an optimistic bubble
	// can be reconciled with the durable one rather than shown twice.
	ActivityID string `json:"activityId,omitempty"`
}

// SteerOrSendConversationResponse reports the single durable outcome selected by
// the atomic steer-or-send operation.
type SteerOrSendConversationResponse struct {
	Outcome        string           `json:"outcome" enum:"steered,sent"`
	TurnID         string           `json:"turnId,omitempty"`
	ProviderTurnID string           `json:"providerTurnId,omitempty"`
	ActivityID     string           `json:"activityId,omitempty"`
	State          domain.TurnState `json:"state,omitempty" enum:"queued,running,completed,recovered,interrupted,failed"`
	Duplicate      bool             `json:"duplicate"`
}

// EditConversationMessageRequest changes the readable text of one durable human
// prompt. Structured content is intentionally absent: the service reuses the
// server-side blocks recorded with the original message.
type EditConversationMessageRequest struct {
	Text            string `json:"text"`
	ClientMessageID string `json:"clientMessageId,omitempty"`
}

// ConversationContentSummaryResponse is a lightweight attachment/resource chip.
// Image bytes and ordinary embedded resource text stay in the server record;
// captured excerpts expose the context the user attached.
type ConversationContentSummaryResponse struct {
	Snapshot        *domain.ChatExcerptSnapshot       `json:"snapshot,omitempty"`
	FileReference   *ConversationFileReferenceRequest `json:"fileReference,omitempty"`
	AnnotationID    string                            `json:"annotationId,omitempty"`
	AnnotationOrder int64                             `json:"annotationOrder,omitempty"`
	Type            string                            `json:"type"`
	MIMEType        string                            `json:"mimeType,omitempty"`
	URI             string                            `json:"uri,omitempty"`
	Name            string                            `json:"name,omitempty"`
	// Text is the readable chat excerpt, separate from captured raw source.
	Text    string `json:"text,omitempty"`
	Comment string `json:"comment,omitempty"`
	// SourceMessageID and SourceRevision let the renderer navigate back to the
	// original transcript message without exposing the internal excerpt URI.
	SourceConversationID string `json:"sourceConversationId,omitempty"`
	SourceMessageID      string `json:"sourceMessageId,omitempty"`
	SourceRevision       *int64 `json:"sourceRevision,omitempty"`
}

// EditConversationMessageResponse identifies the newly selected branch and its
// replacement turn.
type EditConversationMessageResponse struct {
	SourceBranchID string           `json:"sourceBranchId"`
	ActiveBranchID string           `json:"activeBranchId"`
	TurnID         string           `json:"turnId,omitempty"`
	ProviderTurnID string           `json:"providerTurnId,omitempty"`
	State          domain.TurnState `json:"state,omitempty" enum:"queued,running,completed,recovered,interrupted,failed"`
}

// RetryTurnResponse reports the new turn a retry dispatched. The original failed
// turn is not referenced here: it stays failed and unchanged, and both attempts
// remain separately visible in history.
type RetryTurnResponse struct {
	TurnID         string           `json:"turnId,omitempty"`
	ProviderTurnID string           `json:"providerTurnId,omitempty"`
	State          domain.TurnState `json:"state,omitempty" enum:"queued,running,completed,recovered,interrupted,failed"`
}

// ResumeUsageLimitRequest names what the caller means to resume. A field left out
// takes what the session has now; one that no longer holds refuses the resume.
type ResumeUsageLimitRequest struct {
	TurnID    string `json:"turnId,omitempty" maxLength:"200"`
	AccountID string `json:"accountId,omitempty" maxLength:"200"`
	Harness   string `json:"harness,omitempty" maxLength:"64"`
}

// SetTurnAutoResumeRequest opts one usage-limited turn into a scheduled retry.
type SetTurnAutoResumeRequest struct {
	Enabled *bool `json:"enabled"`
}

// ActivateConversationBranchResponse reports the durable head after switching.
type ActivateConversationBranchResponse struct {
	ActiveBranchID string `json:"activeBranchId"`
}

// ConversationModelsResponse is the provider's model catalog plus what is selected.
type ConversationModelsResponse struct {
	Models   []ConversationModelResponse     `json:"models"`
	Selected ConversationTurnSettingsPayload `json:"selected"`
}

// ConversationConfigOptionsResponse is the provider's complete live session
// configuration catalog. Clients replace their cached list after a mutation:
// model changes can add or remove dependent controls.
type ConversationConfigOptionsResponse struct {
	Options []ConversationConfigOptionResponse `json:"options"`
}

// ConversationConfigOptionResponse is one provider-advertised session control.
type ConversationConfigOptionResponse struct {
	ID             string                             `json:"id"`
	Name           string                             `json:"name"`
	Description    string                             `json:"description,omitempty"`
	Category       string                             `json:"category,omitempty"`
	Type           string                             `json:"type" enum:"select,boolean"`
	CurrentValue   string                             `json:"currentValue,omitempty"`
	CurrentBoolean *bool                              `json:"currentBoolean,omitempty"`
	Choices        []ConversationConfigChoiceResponse `json:"choices"`
}

// ConversationConfigChoiceResponse is one value in a provider select.
type ConversationConfigChoiceResponse struct {
	PermissionMode domain.PermissionMode `json:"permissionMode,omitempty" enum:"default,accept-edits,auto,bypass-permissions"`
	Value          string                `json:"value"`
	Name           string                `json:"name"`
	Description    string                `json:"description,omitempty"`
	Group          string                `json:"group,omitempty"`
	GroupName      string                `json:"groupName,omitempty"`
	// UnavailableReason says why the agent refused this choice; empty when it can be picked.
	UnavailableReason string `json:"unavailableReason,omitempty"`
}

// SetConversationConfigOptionRequest selects one provider-advertised value.
// Selects use Value; booleans use Enabled. Exactly one must be present.
type SetConversationConfigOptionRequest struct {
	Value   string `json:"value,omitempty"`
	Enabled *bool  `json:"enabled,omitempty"`
}

// ConversationModelResponse is one model the provider offers.
type ConversationModelResponse struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName"`
	Description string `json:"description,omitempty"`
	// Default marks the model the provider would pick on its own, so a client can
	// label it rather than inventing its own idea of a default.
	Default bool `json:"default"`
	// Efforts are the reasoning levels this model supports, in the provider's
	// order. Empty means the model does not take one.
	Efforts       []string `json:"efforts,omitempty"`
	DefaultEffort string   `json:"defaultEffort,omitempty"`
	// SupportsFast reports that the model can run on the provider's faster tier.
	SupportsFast bool `json:"supportsFast,omitempty"`
}

// ConversationSkillsResponse is the named skills the provider will let this
// session invoke.
//
// An empty list is a real answer, not a failure: it means this agent offers no
// skills, and a client must render that as "no commands" rather than as an error.
type ConversationSkillsResponse struct {
	Skills []ConversationSkillResponse `json:"skills"`
}

// ConversationSkillResponse is one skill a user can invoke by name.
type ConversationSkillResponse struct {
	// Name is the invocable identifier. It is what a client puts in the message
	// text; DisplayName is only a label.
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	Description string `json:"description,omitempty"`
	// InputHint is the provider's short placeholder for command arguments.
	InputHint string `json:"inputHint,omitempty"`
	// Source is where the skill came from (the provider's scope: user, repo,
	// system, admin), so a user can tell a repo skill from one of their own.
	Source string `json:"source,omitempty"`
}

// ConversationTurnSettingsPayload is the provider choices for the next turn. It is
// both the request body for changing them and the echo of what is now stored.
//
// Every field is optional and an empty value means "use the provider's default",
// so clearing a choice and never making one are the same thing.
type ConversationTurnSettingsPayload struct {
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	ApprovalMode    string `json:"approvalMode,omitempty" enum:"default,accept-edits,auto,bypass-permissions"`
	// The rest are described on domain.ConversationSettings.
	FastMode          bool   `json:"fastMode,omitempty"`
	PlanMode          bool   `json:"planMode,omitempty"`
	AutoCompactWindow string `json:"autoCompactWindow,omitempty" enum:"200k,500k,1m,off"`
}

// InterruptConversationRequest is the optional body of a chat Stop. TurnID is
// the conversation turn the user pressed Stop on. With it, a Stop that lands
// after that turn ended cannot cancel a later turn, and a repeated Stop for a
// turn that already stopped succeeds without reaching the agent. Without it the
// in-flight turn is stopped, as older clients expect.
type InterruptConversationRequest struct {
	TurnID string `json:"turnId,omitempty"`
}

// ResolveConversationApprovalRequest answers a pending approval. DecisionID must
// be one the provider offered for that request; AO does not invent options.
type ResolveConversationApprovalRequest struct {
	DecisionID string `json:"decisionId"`
}

// ResolveConversationInputRequest answers a structured form or URL-consent
// request. Content is meaningful only for accept.
type ResolveConversationInputRequest struct {
	Action  string         `json:"action" enum:"accept,decline,cancel"`
	Content map[string]any `json:"content,omitempty"`
}

// AskConversationQuestionsRequest is an agent's ask_user call: questions to
// show in the chat's question card.
type AskConversationQuestionsRequest struct {
	Questions []AskConversationQuestion `json:"questions"`
}

// AskConversationQuestion is one question of an ask_user call.
type AskConversationQuestion struct {
	Question    string                          `json:"question"`
	Header      string                          `json:"header,omitempty"`
	Context     string                          `json:"context,omitempty" description:"A sentence or two of background, shown quieter under the question."`
	Options     []AskConversationQuestionOption `json:"options,omitempty"`
	MultiSelect bool                            `json:"multiSelect,omitempty"`
	ReviewPR    string                          `json:"reviewPr,omitempty" description:"Makes this the question whether to review that pull request. The card offers the agents and models, and is shown only to users who usually review their pull requests."`
	ReviewAsked bool                            `json:"reviewAsked,omitempty" description:"With reviewPr: the user already asked for the review, so the card is always shown."`
}

// AskConversationQuestionOption is one choice a question offers.
type AskConversationQuestionOption struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// AskConversationQuestionsResponse is the user's answer, a skip, or pending
// when the user has not answered within the wait; a pending question's answer
// is sent to the agent as the user's next message.
type AskConversationQuestionsResponse struct {
	Status    string                          `json:"status" enum:"answered,skipped,pending,not_asked"`
	RequestID string                          `json:"requestId,omitempty"`
	Answers   []AskConversationQuestionAnswer `json:"answers,omitempty"`
}

// SuggestConversationRepliesRequest is an orchestrator's suggest_replies call: 2
// to 4 one-click replies to show under the message of the turn it is running.
type SuggestConversationRepliesRequest struct {
	Replies []ConversationQuickReply `json:"replies"`
}

// SuggestObjectiveRequest is an objective an orchestrator suggests for itself. The user's answer in the chat decides
// whether it is saved.
type SuggestObjectiveRequest struct {
	Objective string `json:"objective"`
	// PRWatch offers to watch pull requests for it.
	PRWatch bool `json:"prWatch,omitempty"`
}

// AskConversationQuestionAnswer is the user's answers to one question.
type AskConversationQuestionAnswer struct {
	Question string   `json:"question"`
	Answers  []string `json:"answers"`
}

// RequestConversationSecretRequest is an agent's request_secret call: a private
// card asking the user for one value, or for several named ones.
type RequestConversationSecretRequest struct {
	Label       string                    `json:"label"`
	Reason      string                    `json:"reason"`
	URL         string                    `json:"url,omitempty"`
	Placeholder string                    `json:"placeholder,omitempty"`
	Fields      []ConversationSecretField `json:"fields,omitempty"`
	Value       string                    `json:"value,omitempty"`
}

// ConversationSecretField is one input of a card that asks for several values.
type ConversationSecretField struct {
	Name        string `json:"name"`
	Label       string `json:"label"`
	Placeholder string `json:"placeholder,omitempty"`
	Secret      *bool  `json:"secret,omitempty"`
	Optional    bool   `json:"optional,omitempty"`
}

// RequestConversationSecretResponse names the private files that hold the
// values, never the values. A pending card's answer is sent to the agent as
// the user's next message.
type RequestConversationSecretResponse struct {
	Status    string                   `json:"status" enum:"saved,declined,cancelled,pending"`
	RequestID string                   `json:"requestId,omitempty"`
	Files     []ConversationSecretFile `json:"files,omitempty"`
}

// ConversationSecretFile is one saved value's private file.
type ConversationSecretFile struct {
	Name string `json:"name,omitempty"`
	Path string `json:"path"`
}

// SecretAccountIDParam names one 1Password account added in Settings.
type SecretAccountIDParam struct {
	AccountID string `path:"accountId" description:"1Password account ID from Settings."`
}

// SecretAccountsResponse lists the 1Password accounts added in Settings.
type SecretAccountsResponse struct {
	Accounts []secrets.Account `json:"accounts"`
}

// SaveSecretAccountRequest adds or changes a 1Password account.
type SaveSecretAccountRequest struct {
	Name    string `json:"name"`
	Account string `json:"account"`
}

// SaveSecretFileRequest saves a typed value, or the one at a 1Password
// reference, in a private file.
type SaveSecretFileRequest struct {
	Value     string                  `json:"value,omitempty"`
	Reference *domain.SecretReference `json:"reference,omitempty"`
}

// SaveSecretFileResponse is the private file's path. It is deleted after 24 hours.
type SaveSecretFileResponse struct {
	Path string `json:"path"`
}

// CompactConversationResponse reports a compaction the provider accepted.
//
// Accepted, not finished. The provider takes the request and does the work as its
// own turn over the following seconds, so this says what is about to be reclaimed
// and the settled figures arrive on the timeline as a compaction entry. A client
// that wants the outcome reads the timeline, which is where it belongs anyway:
// the reclaim is durable history, not the answer to one request.
type CompactConversationResponse struct {
	// TokensBefore is the conversation's context position when compaction was
	// requested. Zero means the provider has not reported one yet, in which case
	// AO deliberately claims no figure rather than guessing at one.
	TokensBefore int64 `json:"tokensBefore,omitempty"`
	// TokensAfter is only set by a provider that compacts synchronously. Zero means
	// the reclaim is still in flight.
	TokensAfter int64 `json:"tokensAfter,omitempty"`
}

// ConversationTurnResponse is one request and the work that followed it.
type ConversationTurnResponse struct {
	ResetContext    bool   `json:"resetContext,omitempty"`
	ID              string `json:"id"`
	State           string `json:"state" enum:"queued,running,completed,recovered,interrupted,failed,cancelled"`
	ProviderTurnID  string `json:"providerTurnId,omitempty"`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	// SwitchTo is the agent a queued turn waits to switch to: its message was sent
	// to that agent while another was working. The turns queued behind it run there.
	SwitchTo string `json:"switchTo,omitempty"`
	// RetryOfTurnID is the failed source whose durable prompt created this turn.
	RetryOfTurnID string `json:"retryOfTurnId,omitempty"`
	// AnchorSequence is where the turn sorts when that is not its first item's
	// sequence. A message queued behind a usage limit keeps the sequence it was sent
	// at, before the "Switched" row of the switch that released it, but it ran on the
	// new agent; it sorts just after that row, turns released together in queue order.
	AnchorSequence *float64 `json:"anchorSequence,omitempty"`
	// HasRetryAttempt remains true when the attempt is outside the active branch.
	HasRetryAttempt bool `json:"hasRetryAttempt,omitempty"`
	// HasHumanPrompt includes durable human prompts outside this timeline page.
	HasHumanPrompt bool `json:"hasHumanPrompt,omitempty"`
	HasEventPrompt bool `json:"hasEventPrompt,omitempty"`
	// UserPrompted is whether the user wrote every prompt of the turn, automations they sent included.
	UserPrompted bool                            `json:"userPrompted,omitempty"`
	ErrorMessage string                          `json:"errorMessage,omitempty"`
	FailureCode  string                          `json:"failureCode,omitempty" enum:"provider_key_missing,auth_required"`
	UsageLimit   *ConversationUsageLimitResponse `json:"usageLimit,omitempty"`
	RequestedAt  string                          `json:"requestedAt"`
	StartedAt    *string                         `json:"startedAt,omitempty"`
	CompletedAt  *string                         `json:"completedAt,omitempty"`
	// RolledBack marks a turn an undo discarded. Its messages and activities are
	// absent from this snapshot because the agent no longer remembers them; the turn
	// is still reported so a client can say what was taken back rather than letting
	// the timeline quietly shrink.
	RolledBack bool `json:"rolledBack,omitempty"`
	// Diff is what this turn has changed on disk. Absent when the provider has
	// reported nothing, which is not a claim that nothing changed: an agent
	// without diff support never reports at all.
	//
	// Carried on the snapshot the client already polls rather than behind its own
	// route. A dedicated route would be a second request, on the same cadence, for
	// data this read has already loaded -- the diff belongs to a turn, and the turn
	// list is right here. It also keeps the changed-file view and the timeline from
	// disagreeing, which two independently-timed fetches would eventually do.
	Diff *ConversationTurnDiffResponse `json:"diff,omitempty"`
	// Artifacts are the session artifact files this turn created or edited, as
	// the daemon saw them in the artifact directory when the turn ended. Unlike
	// Diff it does not depend on the provider, so it lists files an agent wrote
	// through a shell command. Absent for a turn the daemon did not watch from its
	// start, or one that changed no artifact.
	Artifacts *ConversationTurnArtifactsResponse `json:"artifacts,omitempty"`
	// Plan is the agent's plan for this turn, or absent when it made none. The
	// provider re-sends the whole plan on every change, so this is the current answer
	// rather than a history of one: the earlier versions are the same plan with fewer
	// steps ticked off.
	Plan *ConversationPlanResponse `json:"plan,omitempty"`
	// QuickReplies are the one-click replies an orchestrator offered with this
	// turn's message. Absent when it offered none.
	QuickReplies *ConversationQuickRepliesResponse `json:"quickReplies,omitempty"`
}

// ConversationQuickRepliesResponse are the one-click replies offered with a turn's message.
type ConversationQuickRepliesResponse struct {
	Replies []ConversationQuickReply `json:"replies"`
	// Sequence is where the conversation was when they were offered. A message of
	// the user's after it makes them stale.
	Sequence int64 `json:"sequence"`
}

// ConversationQuickReply is one suggested reply: the button's words and the message it sends.
type ConversationQuickReply struct {
	Label       string `json:"label"`
	Text        string `json:"text"`
	Recommended bool   `json:"recommended,omitempty"`
}

// ConversationUsageLimitResponse separates a quota pause from other failures.
type ConversationUsageLimitResponse struct {
	ResetsAt    *string `json:"resetsAt,omitempty"`
	AutoResume  bool    `json:"autoResume"`
	ResumeError string  `json:"resumeError,omitempty"`
}

// ConversationPlanResponse is the agent's plan for one turn.
type ConversationPlanResponse struct {
	// Explanation is the agent's note about the plan as a whole, when it gives one.
	Explanation string                         `json:"explanation,omitempty"`
	Steps       []ConversationPlanStepResponse `json:"steps"`
	// SpansTurns marks a list the agent keeps across turns. Later turns carry a
	// copy of the same list.
	SpansTurns bool `json:"spansTurns,omitempty"`
	// Superseded marks a copy of a list that spans turns which a later copy has
	// replaced. Only the copy without it is current.
	Superseded bool `json:"superseded,omitempty"`
}

// ConversationPlanStepResponse is one step of a plan.
//
// Structured, not prose. The per-step status is the whole point -- it is where the
// agent is up to -- and a client that wants a sentence can join the steps, while one
// that wants checkboxes cannot recover them from a sentence.
type ConversationPlanStepResponse struct {
	Text   string `json:"text"`
	Status string `json:"status" enum:"pending,in_progress,completed"`
	// Worked marks a step of a list that spans turns that this turn saw unfinished:
	// added, carried in unfinished, or reopened. Absent on a step it only carried
	// along already done, and on lists the daemon recorded before this field.
	Worked bool `json:"worked,omitempty"`
}

// ConversationTurnArtifactsResponse lists the session artifacts a turn changed.
type ConversationTurnArtifactsResponse struct {
	Files []ConversationTurnArtifactResponse `json:"files"`
}

// ConversationTurnArtifactResponse is one session artifact file a turn changed.
type ConversationTurnArtifactResponse struct {
	// Path is relative to the session's artifact directory, slash-separated, as
	// the session's artifactFiles list it.
	Path   string `json:"path"`
	Status string `json:"status" enum:"added,modified"`
}

// ConversationTurnDiffResponse is a turn's changed-file summary.
type ConversationTurnDiffResponse struct {
	Files []ConversationDiffFileResponse `json:"files"`
	// Truncated reports that the file list was cut at the daemon's cap, so a client
	// does not present a partial list as the whole change.
	Truncated bool `json:"truncated,omitempty"`
}

// ConversationDiffFileResponse is one changed path.
//
// No patch text. The turn view answers "what did this touch, and by how much";
// carrying every hunk would put the full diff into a body polled once a second,
// and AO already has a diff surface for reading the change itself.
type ConversationDiffFileResponse struct {
	Path      string `json:"path"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Status    string `json:"status" enum:"added,modified,deleted,renamed"`
	// OldPath is set only for a rename.
	OldPath string `json:"oldPath,omitempty"`
	// OutsideWorkspace marks a path in neither the session worktree nor its
	// artifact directory, such as an agent's own memory file. The Files panel
	// cannot open it, so a client lists it without offering to.
	OutsideWorkspace bool `json:"outsideWorkspace,omitempty"`
	// RolledBack marks a turn an undo discarded. Its messages and activities are
	// absent from this snapshot because the agent no longer remembers them; the turn
	// is still reported so a client can say what was taken back rather than letting
	// the timeline quietly shrink.
	RolledBack bool `json:"rolledBack,omitempty"`
}

// ConversationMessageResponse is one readable block of text.
type ConversationMessageResponse struct {
	Kind              string                               `json:"kind" enum:"message"`
	ID                string                               `json:"id"`
	TurnID            string                               `json:"turnId,omitempty"`
	Sequence          int64                                `json:"sequence"`
	Revision          int64                                `json:"revision"`
	Role              string                               `json:"role" enum:"user,assistant"`
	Origin            string                               `json:"origin" enum:"human,automation,daemon,provider"`
	Text              string                               `json:"text"`
	Content           []ConversationContentSummaryResponse `json:"content,omitempty"`
	SenderSessionID   string                               `json:"senderSessionId,omitempty"`
	SenderProjectID   string                               `json:"senderProjectId,omitempty"`
	SenderDisplayName string                               `json:"senderDisplayName,omitempty"`
	SenderHost        *MessageSenderHost                   `json:"senderHost,omitempty"`
	// ClientMessageID echoes the sender's idempotency key so a client can match its
	// local echo to this row without comparing text or clocks.
	ClientMessageID string `json:"clientMessageId,omitempty"`
	EditAvailable   bool   `json:"editAvailable"`
	// Streaming is true while more deltas are expected for this message.
	Streaming bool `json:"streaming"`
	// Continuation is the user's one-click "continue" after stopping a turn,
	// shown as a marker instead of a message bubble.
	Continuation bool `json:"continuation,omitempty"`
	// AuthoredByUser marks user-written content AO delivered as automation, such
	// as Browser-panel annotations. Its queued turn can be steered or cancelled.
	AuthoredByUser bool   `json:"authoredByUser,omitempty"`
	CreatedAt      string `json:"createdAt"`
}

// ConversationActivityResponse is one non-message timeline entry.
type ConversationActivityResponse struct {
	Kind     string `json:"kind" enum:"activity"`
	ID       string `json:"id"`
	TurnID   string `json:"turnId,omitempty"`
	Sequence int64  `json:"sequence"`
	Revision int64  `json:"revision"`
	// ActivityKind discriminates the payload in Detail.
	//
	// mcp_tool is not command: an MCP call has a server, a tool name, structured
	// arguments and a structured result, and rendering it as a shell command claimed
	// the agent had run something in the worktree. auto_review is not approval: an
	// approval is a question waiting on a person, while an auto-review is a decision
	// the provider already made on their behalf, and those are opposites.
	ActivityKind string `json:"activityKind" enum:"command,file_change,plan,reasoning,approval,usage,error,system,mcp_tool,auto_review,user_input,ao_action"`
	Status       string `json:"status" enum:"running,completed,recovered,failed,cancelled,pending,resolved"`
	Summary      string `json:"summary"`
	// Detail is the provider-neutral typed payload for this kind. For an approval
	// it carries the provider's own offered decisions, which is what the client
	// renders buttons from.
	//
	// The keys that depend on the kind:
	//
	//   command      command, rawCommand, cwd, exitCode, durationMs, processId,
	//                output (+ outputSource, outputMayBePartial, outputTruncated,
	//                and outputBytes when outputLimit kept only its head and tail),
	//                terminalInput -- the keystrokes the agent sent to the PTY, kept
	//                out of output because the PTY echoes them
	//   file_change  files[] with path, oldPath, status, additions, deletions, patch
	//   reasoning    text -- streamed while the model works, replaced by the
	//                provider's settled summary when the item completes
	//   mcp_tool     server, toolName, namespace, arguments, result, error, success,
	//                progress; output in place of result when outputSource is "tool"
	//   plan         event "plan", explanation, steps[] with text and status
	//   auto_review  reviewId, targetItemId, actionType, command, riskLevel,
	//                rationale, decisionSource, status, durationMs
	//   user_input   inputMode, message, schema, url, elicitationId
	//   system       event -- "compaction", "model.rerouted" or
	//                "auth.reauth_required" -- plus that event's own fields
	//   ao_action    action, operationId, sourceSessionId, targetSessionId,
	//                displayName, previousDisplayName, harness, previousHarness,
	//                href, prNumber, prTitle, error. action is the neutral
	//                outcome (session.spawned, session.terminated,
	//                session.renamed, session.restored, session.agent_switched,
	//                pull_request.claimed, pull_request.created). There is no
	//                event key: an event value is a timeline boundary, and
	//                these actions stay in the ordinary activity batch.
	Detail    map[string]any `json:"detail,omitempty"`
	RequestID string         `json:"requestId,omitempty"`
	// ProviderItemID is the stable parent key used by nested ACP transcripts.
	ProviderItemID string `json:"providerItemId,omitempty"`
	CreatedAt      string `json:"createdAt"`
}

// ConversationOutputQuery names the activity whose whole output is read.
type ConversationOutputQuery struct {
	Sequence int64 `query:"sequence" required:"true" minimum:"1" description:"The activity's conversation sequence, as its page row carries it."`
}

// ConversationOutputResponse is the whole command output of one activity: what
// a page without outputLimit carries for it, without the rest of the page.
type ConversationOutputResponse struct {
	ID       string `json:"id" description:"The activity at that sequence. A client checks it is the row it asked about."`
	Revision int64  `json:"revision"`
	Output   string `json:"output,omitempty" description:"The whole output. Absent when the activity has no text output."`
}

// ConversationSnapshotResponse is the durable read model a client bootstraps from.
type ConversationSnapshotResponse struct {
	ContinueTurnID string `json:"continueTurnId"`
	// SupportsExcerpts advertises daemon-owned source verification separately from
	// provider capabilities. Older daemons silently ignore the excerpts input,
	// so SupportsSteerExcerpts says a steer may carry them too.
	SupportsExcerpts       bool `json:"supportsExcerpts,omitempty"`
	SupportsFileReferences bool `json:"supportsFileReferences,omitempty"`
	SupportsSteerExcerpts  bool `json:"supportsSteerExcerpts,omitempty"`
	// KeepsSlackChannelsApart says a message from a Slack channel is given nothing
	// from elsewhere, and that the history tells what joined its turn. AO Cloud
	// passes channel messages on to, and answers them from, such a daemon only.
	KeepsSlackChannelsApart    bool   `json:"keepsSlackChannelsApart,omitempty"`
	ConversationID             string `json:"conversationId"`
	ActiveBranchID             string `json:"activeBranchId,omitempty"`
	BranchedFromEarlierMessage bool   `json:"branchedFromEarlierMessage"`
	// BatchedDeliveries links each queued turn AO batched into another turn's
	// provider input. The turns list leaves those turns out.
	BatchedDeliveries []domain.ConversationBatchedDelivery `json:"batchedDeliveries,omitempty"`
	SessionID         string                               `json:"sessionId"`
	Harness           string                               `json:"harness,omitempty"`
	Mode              string                               `json:"mode" enum:"chat,tui"`
	// Controller is reported separately from history so a client can tell "no
	// messages yet" apart from "the agent is not running".
	Controller     string `json:"controller" enum:"connecting,ready,busy,recovering,hibernated,stopped"`
	LatestSequence int64  `json:"latestSequence"`
	OldestSequence int64  `json:"oldestSequence,omitempty"`
	HasMoreBefore  bool   `json:"hasMoreBefore"`
	// AfterSequence echoes the afterSequence floor when the daemon applied it: the
	// page then holds only rows after it, and hasMoreBefore means rows between the
	// floor and oldestSequence were left out. Absent means a whole page.
	AfterSequence int64 `json:"afterSequence,omitempty"`
	// SettledThrough echoes settledThrough when the rows after the floor up to it were left out
	// because settledDigest matched. Absent means none were; hasMoreBefore still marks a cut tail.
	SettledThrough int64 `json:"settledThrough,omitempty"`
	// NativeForkAvailableAfterSequence is the first provider-backed human prompt
	// in the active provider scope. It keeps edit gating exact across bounded pages.
	NativeForkAvailableAfterSequence int64                          `json:"nativeForkAvailableAfterSequence"`
	Turns                            []ConversationTurnResponse     `json:"turns"`
	Messages                         []ConversationMessageResponse  `json:"messages"`
	Activities                       []ConversationActivityResponse `json:"activities"`
	// OpenQuestions are pending questions older than the page's oldest row, so a
	// client reading a short tail still knows what the chat waits on.
	OpenQuestions []ConversationActivityResponse    `json:"openQuestions,omitempty"`
	BranchPoints  []ConversationBranchPointResponse `json:"branchPoints,omitempty"`
	// BranchMaterialization says whether the selected provider branch preserved
	// native history or was rebuilt from AO's bounded text transcript. Omitted for
	// conversations that have no durable branch metadata yet.
	BranchMaterialization *ConversationBranchMaterializationResponse `json:"branchMaterialization,omitempty"`
	// Settings are the provider choices for the next turn. Carried on the snapshot
	// the client already polls so the composer can label itself without a second
	// request, and so a choice made on another client shows up here.
	Settings ConversationTurnSettingsPayload `json:"settings"`
	// Title is the name the provider currently gives this thread. Empty means it has
	// not named one, which is not the same as an empty name.
	Title string `json:"title,omitempty"`
	// Usage is how full this conversation is. Omitted until the provider reports,
	// so a client can tell "not known yet" from a conversation using nothing.
	Usage *ConversationUsagePayload `json:"usage,omitempty"`
	// RateLimits is where the account stands. Omitted until the provider reports.
	RateLimits *ConversationRateLimitsPayload `json:"rateLimits,omitempty"`
	// CompactedAt is when history was last summarized to reclaim context, or absent
	// if never. On the snapshot rather than derived from the timeline so a client can
	// label the control without scanning every activity.
	CompactedAt *string `json:"compactedAt,omitempty"`
	// ModelReroute is present when the provider answered with a model other than the
	// one that was asked for. A client MUST prefer this over the selected model when
	// naming what produced the answers: without it the composer keeps advertising a
	// model that is not replying.
	ModelReroute *ConversationModelReroutePayload `json:"modelReroute,omitempty"`
	// Account is the provider account this conversation runs under. Omitted until the
	// provider says anything about it.
	Account *ConversationAccountPayload `json:"account,omitempty"`
	// ThreadState is the provider's own lifecycle view of the thread. It is NOT the
	// session's status, which stays derived from durable facts and is served on the
	// session resource; this is one more such fact.
	ThreadState *ConversationThreadStatePayload `json:"threadState,omitempty"`
	// MCPServers is the startup state of the tool servers this conversation can
	// reach. Empty means none are configured or none has reported. It answers a
	// question the timeline cannot: a tool call that never happened because its
	// server failed to start reads, from the timeline alone, as the agent choosing
	// not to use it.
	MCPServers []ConversationMCPServerPayload `json:"mcpServers,omitempty"`
	// Capabilities names what this session's provider can do, so a client gates a
	// control before drawing it. Sorted, and only the abilities the provider
	// actually has are listed.
	//
	// An open list rather than a fixed set of booleans: drivers gain abilities, and
	// a client that checks for membership keeps working against a daemon that knows
	// about more of them than it does. Absent until a controller is live, because an
	// unstarted session's abilities are not yet known — and a client must treat
	// absent as "do not offer yet" rather than as "cannot".
	Capabilities []string `json:"capabilities,omitempty"`
}

// ConversationBranchMaterializationResponse describes the fidelity of the
// active branch's provider context without exposing provider-owned identifiers.
type ConversationBranchMaterializationResponse struct {
	Strategy        string `json:"strategy" enum:"native,approximate_context,context_reset"`
	ReplayTruncated bool   `json:"replayTruncated"`
}

// ConversationBranchPointResponse describes sibling continuations at one prompt.
type ConversationBranchPointResponse struct {
	TurnID           string `json:"turnId"`
	Position         int    `json:"position"`
	Total            int    `json:"total"`
	PreviousBranchID string `json:"previousBranchId,omitempty"`
	NextBranchID     string `json:"nextBranchId,omitempty"`
}

// ConversationModelReroutePayload is the provider answering with a model other than
// the one that was asked for.
type ConversationModelReroutePayload struct {
	FromModel string `json:"fromModel,omitempty"`
	ToModel   string `json:"toModel"`
	// Reason is the provider's own word for why, carried verbatim rather than
	// translated: AO cannot improve on the provider's account of its own policy.
	Reason string `json:"reason,omitempty"`
	// ProviderTurnID is the turn it happened on, so a client can point at the
	// exchange rather than only at the conversation.
	ProviderTurnID string `json:"providerTurnId,omitempty"`
	At             string `json:"at"`
}

// ConversationAccountPayload is what the provider says about the account behind a
// conversation.
type ConversationAccountPayload struct {
	AuthenticationState   string  `json:"authenticationState,omitempty" enum:"unknown,required,authenticated"`
	AuthVerifiedAt        *string `json:"authVerifiedAt,omitempty"`
	LastAuthFailureAt     *string `json:"lastAuthFailureAt,omitempty"`
	LastAuthFailureReason string  `json:"lastAuthFailureReason,omitempty"`
	AuthFailureID         string  `json:"authFailureId,omitempty"`
	AuthMode              string  `json:"authMode,omitempty"`
	PlanLabel             string  `json:"planLabel,omitempty"`
	// ReauthRequiredAt is when the provider last asked for credentials the daemon
	// does not hold. Present means a demand has not yet been superseded by verified success.
	ReauthRequiredAt *string `json:"reauthRequiredAt,omitempty"`
	ReauthReason     string  `json:"reauthReason,omitempty"`
}

// ConversationThreadStatePayload is the provider's lifecycle view of the thread.
type ConversationThreadStatePayload struct {
	Status string `json:"status,omitempty" enum:"active,idle,not_loaded,system_error,closed"`
	// WaitingOn are the provider's active flags. A thread can be active AND blocked
	// on a person, and those are different states.
	WaitingOn []string `json:"waitingOn,omitempty"`
	// ArchivedAt is present while the provider considers the thread archived.
	// Archiving is reversible, so this returns to absent on unarchive.
	ArchivedAt *string `json:"archivedAt,omitempty"`
	// ClosedAt is when the provider dropped the thread. Recorded rather than acted
	// on: the daemon has never observed this, so tearing a controller down on the
	// strength of it would be a guess.
	ClosedAt *string `json:"closedAt,omitempty"`
}

// ConversationMCPServerPayload is one tool server's startup state.
type ConversationMCPServerPayload struct {
	Name   string `json:"name"`
	Status string `json:"status"`
	// Error is the provider's failure text; FailureReason is its classification,
	// which is actionable in a way a message is not.
	Error         string `json:"error,omitempty"`
	FailureReason string `json:"failureReason,omitempty"`
	Origin        string `json:"origin,omitempty" description:"Scheme and host of a remote server."`
}

// ReloadConversationMCPServersResponse reports the tool servers after a reload.
//
// The list is what the provider reported when asked. Its own startup notifications
// remain the authoritative account and land on the conversation regardless, so a
// client that polls the snapshot will converge on the same answer.
type ReloadConversationMCPServersResponse struct {
	Servers []ConversationMCPServerPayload `json:"servers"`
}

// ConversationMCPSignInRequest names the agent's own tool server to sign in to.
type ConversationMCPSignInRequest struct {
	Server string `json:"server" maxLength:"128"`
}

// SetConversationMCPServerEnabledRequest turns one of the agent's own tool servers on or off.
type SetConversationMCPServerEnabledRequest struct {
	Server  string `json:"server" maxLength:"128"`
	Enabled bool   `json:"enabled"`
}

// ConversationMCPSignInResponse is the page to open and the address that page returns to.
type ConversationMCPSignInResponse struct {
	AuthorizationURL string `json:"authorizationUrl"`
	CallbackURL      string `json:"callbackUrl,omitempty"`
}

// FinishConversationMCPSignInRequest carries the address of the page the browser opened after approval.
type FinishConversationMCPSignInRequest struct {
	Server      string `json:"server" maxLength:"128"`
	CallbackURL string `json:"callbackUrl" maxLength:"4096"`
}

// ConversationUsagePayload is the conversation's token position.
//
// Current state on the snapshot rather than timeline entries: the provider reports
// this after every tool call, and one row per report is what buried the
// conversation before.
type ConversationUsagePayload struct {
	// ContextUsed and ContextWindow are what let a client draw a meter instead of
	// printing a bare number. ContextWindow is 0 when the provider would not state
	// one, and a client must then show the tokens without a fullness claim.
	ContextUsed   int64 `json:"contextUsed"`
	ContextWindow int64 `json:"contextWindow"`
	// The conversation's cumulative spend, which is a different question from
	// fullness: it grows without bound while context rises and falls.
	InputTokens  int64    `json:"inputTokens"`
	OutputTokens int64    `json:"outputTokens"`
	CachedTokens int64    `json:"cachedTokens"`
	TotalTokens  int64    `json:"totalTokens"`
	Cost         *float64 `json:"cost,omitempty"`
	Currency     string   `json:"currency,omitempty"`
}

// ConversationRateLimitsPayload is the account's quota position, which is why a
// turn can fail for reasons that have nothing to do with the request.
type ConversationRateLimitsPayload struct {
	// Percentages in 0..100. Negative means the provider did not report that
	// window, which is not the same as reporting it empty.
	PrimaryUsedPercent   float64 `json:"primaryUsedPercent"`
	SecondaryUsedPercent float64 `json:"secondaryUsedPercent"`
	// Seconds remaining, not the absolute reset instant: a duration cannot read as
	// already-refilled once the snapshot is a few minutes old.
	PrimaryResetsInSeconds   int64  `json:"primaryResetsInSeconds,omitempty"`
	SecondaryResetsInSeconds int64  `json:"secondaryResetsInSeconds,omitempty"`
	PlanLabel                string `json:"planLabel,omitempty"`
	// Title is the name the provider currently gives this thread. Empty means it has
	// none, which is the normal state until something names it.
	Title string `json:"title,omitempty"`
}

// ConversationRequestIDParam is the provider's approval request id. Resolving
// matches on it, so a card left on screen cannot answer a newer request.
type ConversationRequestIDParam struct {
	RequestID string `path:"requestId" description:"Provider approval request identifier. Zero is a legitimate value."`
}

// ConversationConfigIDParam names one provider-advertised session option.
type ConversationConfigIDParam struct {
	ConfigID string `path:"configId" description:"Provider session configuration option identifier."`
}

// ConversationTurnIDParam names one turn in a session's conversation.
type ConversationTurnIDParam struct {
	TurnID string `path:"turnId" description:"AO conversation turn identifier, from the snapshot's turns array."`
}

// PublishRenderRequest is a self-contained HTML page an agent shows inline in
// its chat thread.
type PublishRenderRequest struct {
	HTML   string `json:"html" description:"A complete, self-contained HTML document, at most 25 MiB."`
	Title  string `json:"title" description:"Short name for the page."`
	Height int    `json:"height,omitempty" description:"First-paint frame height in CSS pixels, clamped to 80-2000; the frame then fits the page."`
	// Artifact keeps the page as a session artifact too. A failed save does not fail the publish.
	Artifact bool `json:"artifact,omitempty" description:"Also keep the page as a session artifact, a deliverable the user keeps."`
}

// PublishRenderResponse names the stored page and the timeline row showing it.
type PublishRenderResponse struct {
	RenderID      string `json:"renderId"`
	ActivityID    string `json:"activityId"`
	Path          string `json:"path"`
	ArtifactPath  string `json:"artifactPath,omitempty" description:"With artifact: the absolute path of the kept page."`
	ArtifactError string `json:"artifactError,omitempty" description:"With artifact: why the page was not kept. The page is still published."`
}

// SaveRenderArtifactRequest keeps a published render as a session artifact.
type SaveRenderArtifactRequest struct {
	Title string `json:"title" minLength:"1" maxLength:"200" description:"Name for the file. Characters a file system refuses are replaced."`
}

// SaveRenderArtifactResponse names the file the render was kept as.
type SaveRenderArtifactResponse struct {
	Path string `json:"path" description:"The file, relative to the session's artifact directory."`
	Name string `json:"name"`
}

// RenderCheckRequest is a page an agent wants to see before it publishes it.
type RenderCheckRequest struct {
	HTML  string `json:"html" description:"A complete, self-contained HTML document, at most 25 MiB."`
	Width int    `json:"width,omitempty" description:"Viewport width in CSS pixels, 240-1600. Defaults to 720."`
}

// RenderCheckScreenshot is the page as the desktop app drew it.
type RenderCheckScreenshot struct {
	MimeType string `json:"mimeType"`
	Data     string `json:"data" description:"Base64 PNG."`
	Width    int    `json:"width" description:"Page width the screenshot shows, in CSS pixels."`
	Height   int    `json:"height" description:"Page height the screenshot shows, in CSS pixels."`
	// The desktop app scales a very large image down so it can be handed back.
	ImageWidth  int `json:"imageWidth,omitempty" description:"PNG width in pixels, when it differs from the page width."`
	ImageHeight int `json:"imageHeight,omitempty" description:"PNG height in pixels, when it differs from the page height."`
}

// RenderConsoleMessage is one console line the page wrote while it loaded.
type RenderConsoleMessage struct {
	Level string `json:"level" enum:"debug,log,warning,error"`
	Text  string `json:"text"`
}

// RenderCheckResponse reports how the page rendered.
type RenderCheckResponse struct {
	Screenshot      RenderCheckScreenshot  `json:"screenshot"`
	ContentHeight   int                    `json:"contentHeight" description:"Height the page needs at this width, in CSS pixels."`
	ConsoleMessages []RenderConsoleMessage `json:"consoleMessages"`
	Network         string                 `json:"network" enum:"public,none" description:"Network the page could use. none when the agent's own sandbox has no network, so remote resources did not load."`
}

// RenderIDParam names a published render.
type RenderIDParam struct {
	RenderID string `path:"renderId" description:"Render identifier returned when the page was published."`
}

// PublishMediaRequest posts a photo or video inline in the current chat thread.
type PublishMediaRequest struct {
	UploadID string `json:"uploadId,omitempty" description:"Pending upload identifier from POST /api/v1/attachment-uploads. Preferred for streaming files of any size."`
	Data     string `json:"data,omitempty" description:"Base64-encoded photo or video bytes for small direct requests. Mutually exclusive with uploadId."`
	Title    string `json:"title,omitempty" maxLength:"200" description:"Optional short title for the photo or video."`
	Caption  string `json:"caption,omitempty" maxLength:"500" description:"Optional caption displayed beneath the photo or video."`
	Filename string `json:"filename,omitempty" maxLength:"255" description:"Original file name, used as a default title and format hint."`
	Artifact bool   `json:"artifact,omitempty" description:"Also keep the photo or video as a session artifact."`
}

// PublishMediaResponse names the stored photo or video and the timeline row showing it.
type PublishMediaResponse struct {
	MediaID       string `json:"mediaId"`
	ActivityID    string `json:"activityId"`
	Kind          string `json:"kind" enum:"image,video"`
	MimeType      string `json:"mimeType"`
	Bytes         int64  `json:"bytes"`
	Path          string `json:"path"`
	ArtifactPath  string `json:"artifactPath,omitempty" description:"With artifact: the absolute path of the kept media file."`
	ArtifactError string `json:"artifactError,omitempty" description:"With artifact: why the media file was not kept. The media is still posted."`
}

// SaveMediaArtifactRequest keeps a posted photo or video as a session artifact.
type SaveMediaArtifactRequest struct {
	Title string `json:"title" minLength:"1" maxLength:"200" description:"Name for the file. Characters a file system refuses are replaced."`
}

// SaveMediaArtifactResponse names the file the media was kept as.
type SaveMediaArtifactResponse struct {
	Path string `json:"path" description:"The file, relative to the session's artifact directory."`
	Name string `json:"name"`
}

// MediaIDParam names a posted photo or video.
type MediaIDParam struct {
	MediaID string `path:"mediaId" description:"Media identifier returned when the photo or video was posted."`
}

// ConversationBranchIDParam names one durable provider-thread branch.
type ConversationBranchIDParam struct {
	BranchID string `path:"branchId" description:"Conversation branch identifier, from a snapshot branch navigation point."`
}

// RollbackConversationRequest is the optional body of a conversation rollback.
// RestoreFiles also puts the worktree back to how it was before the turn; a
// client sets it only after showing the user which files will change, and sends
// that preview's PlanID with it. Without it only the conversation is rolled
// back, which is all an older client promises.
type RollbackConversationRequest struct {
	RestoreFiles bool `json:"restoreFiles,omitempty"`
	// PlanID is the planId of the preview the user confirmed, required with
	// RestoreFiles. If the files changed since, the rollback is refused with
	// CHAT_ROLLBACK_FILES_CHANGED and nothing changes.
	PlanID string `json:"planId,omitempty"`
}

// RollbackPreviewResponse says what rolling back to a turn would do to the
// worktree.
type RollbackPreviewResponse struct {
	// FilesRestorable is false when AO cannot put the files back; Reason says why,
	// and a rollback then changes only the conversation.
	FilesRestorable bool   `json:"filesRestorable"`
	Reason          string `json:"reason,omitempty"`
	// Files lists every path a restore changes; TotalFiles counts them.
	Files      []RollbackFileChange `json:"files"`
	TotalFiles int                  `json:"totalFiles"`
	// CommitsSince counts commits made on the branch after the turn. A restore
	// leaves them in place, so their changes come back as uncommitted edits.
	CommitsSince int `json:"commitsSince"`
	// PlanID identifies this list of files; a rollback that restores them sends it
	// back. Empty when the files cannot be restored.
	PlanID string `json:"planId,omitempty"`
}

// RollbackFileChange is one file a rollback would restore.
type RollbackFileChange struct {
	Path string `json:"path"`
	// Change is restored (deleted since, comes back), reverted (edited since, its
	// earlier contents come back) or removed (created since, deleted).
	Change string `json:"change" enum:"restored,reverted,removed"`
}

// RollbackConversationResponse reports what an undo discarded.
type RollbackConversationResponse struct {
	// TurnsDiscarded counts the turns the agent no longer remembers, including the
	// one the caller named. A client can say how much was taken back instead of
	// leaving the user to notice the timeline is shorter.
	TurnsDiscarded int `json:"turnsDiscarded"`
}

// SetConversationTitleRequest names the provider's thread.
type SetConversationTitleRequest struct {
	Title string `json:"title"`
}

// SetConversationTitleResponse echoes the normalized title.
//
// Accepted rather than applied: the provider confirms the name and then reports it
// back on its own event, and that report is what updates AO's rows. So this is the
// title AO asked for, which is not yet proof the session label has moved.
type SetConversationTitleResponse struct {
	Title string `json:"title"`
}

/* ---- settings ---------------------------------------------------------- */

// SettingsResponse is the daemon-owned preference set.
type SettingsResponse struct {
	// HarnessDefaults are per-harness preferences, keyed by harness id: the
	// models pickers leave out, and the model and effort a session on that
	// harness starts with when neither the spawn nor the project role names one.
	HarnessDefaults map[string]domain.HarnessDefault `json:"harnessDefaults,omitempty"`
	// StandaloneDefault is the agent, model, and effort a session without a
	// project starts with when the spawn names none.
	StandaloneDefault domain.StandaloneDefault `json:"standaloneDefault" description:"The agent, model and effort a session without a project starts with when the spawn names none (Settings, Agents). An empty agent leaves the client's last-used agent in place."`
	// DefaultSessionMode applies to sessions created from now on. Changing it
	// never alters an existing session; only an explicit interface transition can.
	DefaultSessionMode string `json:"defaultSessionMode" enum:"chat,tui"`
	// ChatHarnesses are the agents that can run in chat mode today. Empty means
	// chat cannot be used yet, which a client should say plainly.
	ChatHarnesses []string `json:"chatHarnesses"`
	// Client is the deployment's client identity (AO_CLIENT); empty when unset.
	Client string `json:"client"`
	// LocalEnabled reports whether the local offering is available.
	LocalEnabled bool `json:"localEnabled"`
	// ChatHibernationEnabled is the developer-mode gate for idle Chat process shutdown.
	ChatHibernationEnabled bool `json:"chatHibernationEnabled"`
	// VersionRefresh moves idle open sessions to a harness release installed while they ran.
	VersionRefresh bool `json:"versionRefresh" description:"After a harness update, idle open sessions restart on the new release instead of running the old one until they happen to restart."`
	// ComputerUse gives new chat sessions the computer-use tools.
	ComputerUse    bool `json:"computerUse" description:"New chat sessions get tools to drive desktop apps through Cua Driver (Settings, Computer use agents)."`
	AccountHandoff bool `json:"accountHandoff" description:"A Chat turn refused for a usage limit moves its session to another signed-in account of the same agent with room, and the prompt is retried there once (Settings, Agent accounts)."`
	// ClaudeInChrome is the app's Claude in Chrome choice for Claude Code.
	ClaudeInChrome string `json:"claudeInChrome" enum:"follow,on,off" description:"Claude in Chrome for every Claude Code launch (Settings, Agents, Claude Code): follow uses Claude's own setting; on and off override it. Open Claude chats restart in the background to apply a change."`
	// CommitAttribution is the Orchestrator attribution beta.
	CommitAttribution bool `json:"commitAttribution" description:"Beta: new sessions add a Co-authored-by: orchestrator-inc[bot] trailer to commits and an Generated by Orchestrator line to PR bodies, unless the project turns them off."`
	// MoreArtifacts is the More Artifacts preview.
	MoreArtifacts bool `json:"moreArtifacts" description:"Preview: slides are edited in the artifact viewer, and new sessions are told how to write them (Settings, General, in Developer mode)."`
	// SkillSharing gives every agent the user's skills it does not load itself.
	SkillSharing bool `json:"skillSharing" description:"Sessions get the user's skills from ~/.agents, ~/.claude and ~/.codex that their agent does not load itself, inside Orchestrator only. A running session follows at its next resume."`
	// BrowserScripts lets agents run scripts in the Browser panel.
	BrowserScripts *bool `json:"browserScripts,omitempty" description:"Absent when the connected desktop app has no script engine. Agents can run a whole script in the Browser panel with browser_run (Settings, Browser). Off refuses it and puts every browser command back on agent-browser, from the next command."`
	BackgroundCI   bool  `json:"backgroundCi" description:"Allow PR event subscriptions and mid-turn CI feedback on this machine."`
	// NotificationsRevamp mirrors the app's Notifications revamp preview.
	NotificationsRevamp bool `json:"notificationsRevamp" description:"Developer mode: the app's Notifications revamp preview is on. The app keeps it in step with its own switch. While it is off the daemon records no notification when a session finishes replying to the user."`
	// OrchestratorMode is which interface the app shows over the same projects.
	OrchestratorMode domain.OrchestratorMode `json:"orchestratorMode" enum:"v1,v2" description:"Which interface the app shows over the same projects: v1 (projects) or v2 (bots). The daemon behaves the same in both. A host whose settings have no orchestratorMode predates V2."`
	// OrchestratorNotifications is which V2 orchestrator messages notify the user.
	OrchestratorNotifications OrchestratorNotificationSettings `json:"orchestratorNotifications" description:"Which of a V2 orchestrator's messages notify the user. Every message reaches the chat either way."`
	// ArchiveOnMerge archives a worker session once all its pull requests merge.
	ArchiveOnMerge bool `json:"archiveOnMerge" description:"A worker session is archived once all its pull requests merge. Off keeps sessions open after merge. Applies to open and future worker sessions."`
	// SessionRetentionDays is how long an archived session is kept.
	SessionRetentionDays int `json:"sessionRetentionDays" description:"Days an archived session whose worktree is released is kept before the daemon deletes it permanently; 0 keeps it."`
	// CloudEnabled reports whether the cloud offering is available: on for
	// everyone unless AO_CLOUD_OFFERING switches it off, given a configured
	// control plane.
	CloudEnabled bool `json:"cloudEnabled"`
	// CloudControlPlaneURL is the cloud control plane base URL; empty when no
	// control plane is configured.
	CloudControlPlaneURL string `json:"cloudControlPlaneUrl"`
	// TrackerIntakeEnabled reports the AO_TRACKER_INTAKE gate, so a client can
	// avoid offering a per-project intake control the daemon will ignore.
	TrackerIntakeEnabled bool `json:"trackerIntakeEnabled"`
	LocalOnly            bool `json:"localOnly" description:"This daemon runs with Local only on: no analytics, error reports, Cloud, tunnel, phone push, price downloads or update checks of its own, and other devices reach it only over Tailscale."`
	LocalOnlyForced      bool `json:"localOnlyForced" description:"AO_LOCAL_ONLY turned Local only on, so the saved choice cannot turn it off."`
}

// AgentInstallerCatalogResponse is the body of GET /api/v1/agents/installers.
type AgentInstallerCatalogResponse struct {
	Agents []systeminstall.AgentPlan `json:"agents"`
}

// UpdateSessionInterfaceRequest changes the default interface for new sessions.
type UpdateSessionInterfaceRequest struct {
	DefaultSessionMode string `json:"defaultSessionMode" enum:"chat,tui"`
}

// UpdateHarnessDefaultRequest changes one harness's preferences. A field left
// out keeps its saved value; at least one is required.
type UpdateHarnessDefaultRequest struct {
	// DisabledModels lists the model ids (each up to 256 characters) clients
	// should leave out of their pickers. An empty list offers every catalog model.
	DisabledModels *[]string `json:"disabledModels,omitempty" maxItems:"20000"`
	// Permissions is the mode new sessions start in when neither the session nor
	// its project sets one; empty clears it. Claude Code only.
	Permissions *domain.PermissionMode `json:"permissions,omitempty" enum:",default,accept-edits,auto,bypass-permissions"`
	// DefaultModel is the model a session on this harness starts with when the
	// spawn and the project role name none. Empty clears it.
	DefaultModel *string `json:"defaultModel,omitempty" maxLength:"256"`
	// DefaultEffort goes with DefaultModel where the harness takes an effort.
	// Empty clears it.
	DefaultEffort *string `json:"defaultEffort,omitempty" maxLength:"64"`
}

// UpdateStandaloneDefaultRequest replaces the default for sessions without a
// project. An empty agent clears it; a model or effort needs an agent.
type UpdateStandaloneDefaultRequest struct {
	Agent  string `json:"agent"`
	Model  string `json:"model,omitempty" maxLength:"256"`
	Effort string `json:"effort,omitempty" maxLength:"64"`
}

// UpdateVersionRefreshRequest flips whether open sessions move to new harness releases.
type UpdateVersionRefreshRequest struct {
	Enabled *bool `json:"enabled"`
}

// UpdateSessionRetentionRequest sets how long archived sessions are kept.
type UpdateSessionRetentionRequest struct {
	Days *int `json:"days" description:"Days to keep an archived session whose worktree is released; 0 keeps it." minimum:"0" maximum:"3650"`
}

// UpdateComputerUseRequest flips whether new chat sessions get the computer-use tools.
type UpdateComputerUseRequest struct {
	Enabled *bool `json:"enabled"`
}

// UpdateLocalOnlyRequest saves the Local only choice for the next start.
type UpdateLocalOnlyRequest struct {
	Enabled *bool `json:"enabled"`
}

// UpdateArchiveOnMergeRequest turns archive on merge on or off.
type UpdateArchiveOnMergeRequest struct {
	Enabled *bool `json:"enabled"`
}

// UpdateAccountHandoffRequest turns the usage-limit account handoff on or off.
type UpdateAccountHandoffRequest struct {
	Enabled *bool `json:"enabled"`
}

// UpdateCommitAttributionRequest switches the Orchestrator attribution beta.
type UpdateCommitAttributionRequest struct {
	Enabled *bool `json:"enabled"`
}

// UpdateMoreArtifactsRequest switches the More Artifacts preview.
type UpdateMoreArtifactsRequest struct {
	Enabled *bool `json:"enabled"`
}

// UpdateChatHibernationRequest flips the daemon-owned idle Chat gate.
type UpdateChatHibernationRequest struct {
	Enabled *bool `json:"enabled"`
}

// UpdateOrchestratorModeRequest switches the Orchestrator mode.
type UpdateOrchestratorModeRequest struct {
	Mode domain.OrchestratorMode `json:"mode" enum:"v1,v2"`
}

// OrchestratorNotificationSettings is which V2 orchestrator messages notify the user.
type OrchestratorNotificationSettings struct {
	NeedsYou bool `json:"needsYou" description:"Notify when an orchestrator asks something or waits for the user. On by default."`
	Routines bool `json:"routines" description:"Notify when an orchestrator passes on a routine's result. Off by default."`
}

// UpdateOrchestratorNotificationsRequest switches the orchestrator notifications it names.
type UpdateOrchestratorNotificationsRequest struct {
	NeedsYou *bool `json:"needsYou,omitempty"`
	Routines *bool `json:"routines,omitempty"`
}

// UpdateNotificationsRevampRequest switches the Notifications revamp setting.
type UpdateNotificationsRevampRequest struct {
	Enabled *bool `json:"enabled"`
}

// LocalSkillFolderParam names one of the user's own skills on this computer.
type LocalSkillFolderParam struct {
	Folder string `path:"folder" description:"The skill's folder name."`
}

// LocalSkillResponse is one of the user's own skills on this computer.
type LocalSkillResponse struct {
	Folder      string `json:"folder"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Hash        string `json:"hash" description:"SHA-256 over the skill's files, as AO Cloud stores it."`
	Bytes       int64  `json:"bytes"`
	Files       int    `json:"files"`
}

// UnreadableLocalSkill is a skill folder that could not be read whole.
type UnreadableLocalSkill struct {
	Folder string `json:"folder"`
	Reason string `json:"reason"`
}

// LocalSkillsResponse lists the user's own skills on this computer, for Cloud.
type LocalSkillsResponse struct {
	Device     string                 `json:"device" description:"This computer's id for the skills it uploads."`
	Skills     []LocalSkillResponse   `json:"skills"`
	Unreadable []UnreadableLocalSkill `json:"unreadable" description:"Skill folders that exist but could not be read; keep their Cloud copies."`
}

// ReceivedSkillsDeviceParam names the computer that sent skills to this one.
type ReceivedSkillsDeviceParam struct {
	Device string `path:"device" description:"The sending computer's id, as /settings/cloud-skills/local gives it."`
}

// ReceivedSkillParam names one skill another computer sent.
type ReceivedSkillParam struct {
	Device string `path:"device" description:"The sending computer's id, as /settings/cloud-skills/local gives it."`
	Folder string `path:"folder" description:"The skill's folder name."`
}

// ReceivedSkillHashParam carries the hash of the skill in the body.
type ReceivedSkillHashParam struct {
	Hash string `header:"X-AO-Skill-SHA256" required:"true" description:"SHA-256 over the skill's files, as its bundle route gives it."`
}

// ReceivedSkillResponse is one skill another computer sent.
type ReceivedSkillResponse struct {
	Folder     string `json:"folder"`
	Name       string `json:"name"`
	Hash       string `json:"hash" description:"Empty when the last write did not finish; send the skill again."`
	Bytes      int64  `json:"bytes"`
	Overridden bool   `json:"overridden" description:"A different skill of this name is installed on this computer, and its sessions use that one."`
}

// ReceivedSkillsResponse lists the skills one computer sent.
type ReceivedSkillsResponse struct {
	Skills []ReceivedSkillResponse `json:"skills"`
}

// PackSkillRequest names a skill folder or .zip the person picked to add to Cloud.
type PackSkillRequest struct {
	Path string `json:"path" description:"Absolute path of the skill folder or .zip file."`
}

// UpdateBrowserScriptsRequest switches browser scripts.
type UpdateBrowserScriptsRequest struct {
	Enabled *bool `json:"enabled"`
}

// UpdateSkillSharingRequest switches skill sharing.
type UpdateSkillSharingRequest struct {
	Enabled *bool `json:"enabled"`
}

// UpdateClaudeInChromeRequest saves the Claude in Chrome choice.
type UpdateClaudeInChromeRequest struct {
	Mode string `json:"mode" required:"true" enum:"follow,on,off"`
}

// ClaudeInChromeStatusResponse is the Claude in Chrome settings page.
type ClaudeInChromeStatusResponse struct {
	Mode          string `json:"mode" enum:"follow,on,off" description:"The app's choice: follow Claude's own setting, or turn it on or off for every Claude Code launch."`
	ClaudeSetting bool   `json:"claudeSetting" description:"Whether Claude's own setting (its Enabled by default, or CLAUDE_CODE_ENABLE_CFC in the daemon's environment) turns Claude in Chrome on."`
	Enabled       bool   `json:"enabled" description:"Whether a Claude Code chat in a project that sets nothing gets Claude in Chrome under the current choice."`
	SignIn        string `json:"signIn" enum:"claude,api_key,cloud_provider,none,unknown" description:"How Claude Code is signed in. Claude in Chrome needs a Claude plan (claude)."`
	// Progress is how far open Claude Code chats are in taking the current choice.
	Progress ClaudeInChromeProgressDTO `json:"progress"`
	// Overrides are projects whose environment sets CLAUDE_CODE_ENABLE_CFC, which wins for their chats.
	Overrides []ClaudeInChromeOverrideDTO `json:"overrides"`
}

// ClaudeInChromeProgressDTO counts open Claude Code chats by how far they are
// in taking the current Claude in Chrome choice.
type ClaudeInChromeProgressDTO struct {
	Open       int `json:"open" description:"Open Claude Code chats as of the last check."`
	Restarting int `json:"restarting" description:"Chats still to restart in the background, such as one in the middle of a reply."`
	Restarted  int `json:"restarted" description:"Chats restarted since the choice last changed."`
}

// ClaudeInChromeOverrideDTO is a project whose environment decides Claude in
// Chrome for its own chats.
type ClaudeInChromeOverrideDTO struct {
	ProjectID string `json:"projectId"`
	Name      string `json:"name"`
	On        bool   `json:"on"`
}

// UpdateBackgroundCIRequest switches Background CI.
type UpdateBackgroundCIRequest struct {
	Enabled *bool `json:"enabled"`
}

// capabilityNames lists the abilities a provider has, sorted so a client sees a
// stable list rather than Go's map order. Only true entries are named: a
// capability the driver reports as false is one it cannot do, which is the same
// answer as not naming it, and listing both states would invite a client to read
// presence rather than value.
func capabilityNames(caps ports.ChatCapabilities) []string {
	if len(caps) == 0 {
		return nil
	}
	names := make([]string, 0, len(caps))
	for name, has := range caps {
		if has {
			names = append(names, string(name))
		}
	}
	if len(names) == 0 {
		return nil
	}
	sort.Strings(names)
	return names
}

// TriggerReviewRequest is the optional body of the review trigger route. An
// empty harness keeps the project's configured reviewer; setting one overrides
// it for this pass only, without editing project config, so one session's choice
// cannot change what another session in the project runs. A pass-only override
// reviewer retires from the session's reviewer pane once its pass ends.
type TriggerReviewRequest struct {
	Harness            domain.ReviewerHarness       `json:"harness,omitempty" enum:"claude-code,codex,copilot,cursor,kilocode,opencode,opencode-v2,kiro,pi,agy,devin,droid,kimi,kimchi,muse,amp,aider,grok,crush,auggie,cline,autohand"`
	AgentConfig        domain.AgentConfig           `json:"agentConfig,omitempty"`
	InterfaceMode      domain.ReviewerInterfaceMode `json:"interfaceMode,omitempty" enum:"chat,tui"`
	PRURL              string                       `json:"prUrl,omitempty" description:"Restrict the pass to this pull request, attaching it to the session first if AO does not track it yet (never from another active session). Omit to review every eligible PR on the session."`
	RequesterSessionID domain.SessionID             `json:"requesterSessionId,omitempty" description:"Agent session that requested the pass and should receive its final outcome."`
	// Source labels who asked for the pass. Omitted means a person (manual).
	Source string `json:"source,omitempty" enum:"manual,agent" description:"Who requested the pass: manual (a person, the default) or agent (an AO session through the CLI)."`
	// RejectReviewedHead is the CLI's same-commit policy. Omitting it keeps the
	// reuse behavior the desktop app relies on.
	RejectReviewedHead bool   `json:"rejectReviewedHead,omitempty" description:"Return 409 instead of reusing when every open PR head is already being reviewed or already has a review."`
	Rerun              bool   `json:"rerun,omitempty" description:"Start a fresh pass for already-reviewed current heads; a different reviewer may run alongside one that is still running. A person's rerun reuses an active pass from the same reviewer; an agent's rerun returns 409 REVIEW_ALREADY_RUNNING instead."`
	EnableAutoInject   bool   `json:"enableAutoInject,omitempty" description:"Turn on the worker session's review auto-inject once a pass has started, so the reviewer's PR review comments reach the worker."`
	Instructions       string `json:"instructions,omitempty" maxLength:"4000" description:"Focus for this pass only, given to the reviewer as guidance on where to look. It does not change the reviewer's rules, its verdict or later passes. A trigger that carries it is refused rather than reusing a pass that was not given it."`
}

// ResolveReviewCommentRequest is the body of POST /api/v1/sessions/{sessionId}/reviews/comments/resolve.
type ResolveReviewCommentRequest struct {
	PullRequestURL string `json:"pullRequestUrl,omitempty" description:"Tracked pull request URL. Required when the session has multiple PRs."`
	CommentURL     string `json:"commentUrl" description:"Provider URL of the unresolved review comment to resolve."`
}

// ResolveReviewCommentResponse is returned after AO resolves a provider review thread.
type ResolveReviewCommentResponse struct {
	OK bool `json:"ok"`
}

// RequestRereviewRequest is the body of POST /api/v1/sessions/{sessionId}/reviews/rerequest.
type RequestRereviewRequest struct {
	PullRequestURL string `json:"pullRequestUrl,omitempty" description:"Tracked pull request URL. Required when the session has multiple PRs."`
	ReviewerID     string `json:"reviewerId" description:"Provider login of the reviewer to ask for another review."`
}

// RequestRereviewResponse is returned after AO asks the SCM provider for another review.
type RequestRereviewResponse struct {
	OK bool `json:"ok"`
}

// MobileDeviceResponse is one row of the device list: a device with its own token,
// a phone on the pairing password, or the account's devices.
type MobileDeviceResponse struct {
	ID                   string    `json:"id" description:"What DELETE /api/v1/mobile/devices/{id} takes."`
	Kind                 string    `json:"kind" enum:"device,password,account" description:"device: holds its own token. password: a phone that still uses the pairing password, so removing it only stops its notifications. account: every device signed in to the linked account; they share one token."`
	InstallID            string    `json:"installId" description:"The phone's install id, or empty for a device that never registered for notifications."`
	Token                string    `json:"token,omitempty"`
	Platform             string    `json:"platform,omitempty"`
	DeviceName           string    `json:"deviceName,omitempty"`
	Live                 bool      `json:"live" description:"True when the device is connected, or the phone's app is open and polling."`
	NotificationsEnabled bool      `json:"notificationsEnabled" description:"True when this device has a push token registered."`
	CreatedAt            time.Time `json:"createdAt"`
	LastSeenAt           time.Time `json:"lastSeenAt"`
}

// MobileDevicesResponse is the { devices } envelope for the roster.
type MobileDevicesResponse struct {
	Devices []MobileDeviceResponse `json:"devices"`
}

// MobileDeviceIDParam is the {id} path parameter for the device list routes.
type MobileDeviceIDParam struct {
	ID string `path:"id" description:"The row's id from the device list."`
}

// CreateConversationSideChatRequest opens an independent launch-scoped side chat.
type CreateConversationSideChatRequest struct {
	ForceNew       bool                                 `json:"forceNew,omitempty"`
	Label          string                               `json:"label,omitempty" maxLength:"80"`
	IdempotencyKey string                               `json:"idempotencyKey"`
	Reference      *ConversationExcerptReferenceRequest `json:"reference,omitempty"`
}

// CreateConversationSideChatResponse identifies a side without activating it.
type CreateConversationSideChatResponse struct {
	Side domain.SideConversation `json:"side"`
}

// SendSideQuestionRequest carries a side question and its references.
type SendSideQuestionRequest struct {
	Text            string                                `json:"text"`
	ClientMessageID string                                `json:"clientMessageId"`
	References      []ConversationExcerptReferenceRequest `json:"references,omitempty"`
	Attachments     []ConversationImageContentRequest     `json:"attachments,omitempty"`
	Resources       []ConversationResourceContentRequest  `json:"resources,omitempty"`
}

// SideQuestionResponse returns an accepted side question.
type SideQuestionResponse struct {
	Turn domain.SideTurn `json:"turn"`
}

// SideChatSnapshotResponse returns a side conversation snapshot.
type SideChatSnapshotResponse struct {
	Snapshot domain.SideSnapshot `json:"snapshot"`
}

// SideChatListResponse lists side conversations for a main chat.
type SideChatListResponse struct {
	Sides []domain.SideConversation `json:"sides"`
}

// SideSettingsRequest updates model settings for a side chat.
type SideSettingsRequest struct {
	Model  string `json:"model"`
	Effort string `json:"effort"`
}

// SideDraftRequest saves a launch-scoped side draft.
type SideDraftRequest struct {
	ContentJSON string `json:"contentJson"`
}

// ComposerDraftRequest reports whether a chat composer holds unsent text, so PR
// feedback waits to go with the user's message. Repeat it while the text stays.
type ComposerDraftRequest struct {
	HasDraft *bool `json:"hasDraft" nullable:"false"`
	// ComposerID names the reporting composer, so its clear leaves other composers' holds.
	ComposerID string `json:"composerId,omitempty" description:"Names the reporting composer. Reports without it share one hold."`
}

// SideDraftResponse returns a launch-scoped side draft.
type SideDraftResponse struct {
	ContentJSON string `json:"contentJson"`
}

// SideChatIDParam identifies a side chat in a route.
type SideChatIDParam struct {
	SideID string `path:"sideId" description:"Independent side chat identifier."`
}

// SideChatPageQuery controls side transcript pagination.
type SideChatPageQuery struct {
	Before string `query:"before,omitempty" description:"Read side turns older than this RFC3339 timestamp."`
	Limit  *int   `query:"limit,omitempty" minimum:"1" maximum:"500"`
}

// SideChatLaunchClaimRequest claims a desktop launch for side chat recovery.
type SideChatLaunchClaimRequest struct {
	AppRunID string `json:"appRunId"`
}

// SideChatLaunchState carries the side state retained by Electron for recovery.
type SideChatLaunchState struct {
	Numbers  map[domain.SessionID]int     `json:"numbers,omitempty"`
	AppRunID string                       `json:"appRunId"`
	Sides    []chatsvc.SideRecoveryRecord `json:"sides"`
}

// SideLabelRequest renames a side conversation.
type SideLabelRequest struct {
	Label string `json:"label"`
}

// AgentAccountIDParam documents an agent account route identifier.
type AgentAccountIDParam struct {
	AccountID string `path:"accountId" description:"Agent account identifier; device-claude, device-codex and device-agy are this computer's own logins."`
}

// AgentAccountLoginIDParam documents a sign-in operation route identifier.
type AgentAccountLoginIDParam struct {
	OperationID string `path:"operationId" description:"Agent account sign-in operation identifier."`
}

// AgentAccountSessionIDParam documents the session whose account is read or moved.
type AgentAccountSessionIDParam struct {
	SessionID string `path:"sessionId" description:"AO session identifier."`
}

// AgentAccountListQuery documents GET /agents/accounts.
type AgentAccountListQuery struct {
	Refresh bool `query:"refresh" description:"Read identity and limits again even when the last reading is fresh."`
	Cached  bool `query:"cached" description:"Return cached readings and refresh stale accounts in the background. For polling displays."`
}

// AgentAccountUsageQuery documents GET /agents/accounts/usage.
type AgentAccountUsageQuery struct {
	Days int `query:"days" minimum:"1" maximum:"90" description:"Days of usage to sum, today included. Defaults to 30."`
}

// AgentAccountResponse is one account with its latest readings.
type AgentAccountResponse struct {
	ID       string                      `json:"id"`
	Provider domain.AgentAccountProvider `json:"provider" enum:"claude,codex,agy,opencode,grok"`
	// Harness is the agent that runs on the account, so a client matches a
	// session's harness to its accounts without its own copy of the providers.
	Harness domain.AgentHarness `json:"harness,omitempty"`
	// Device marks the computer's own login, which AO launches with the CLI's
	// config folder untouched.
	Device bool `json:"device"`
	// Kind is how the account signs its CLI in: a subscription, a subscription
	// setup token, an API key, or a metered (per-token) sign-in such as
	// Anthropic Console. API key and metered accounts bill per token, have no
	// limits, and are never moved to or from at a usage limit.
	Kind domain.AgentAccountKind `json:"kind" enum:"subscription,setup_token,api_key,metered"`
	// Name is the label the user gave the account; KeyHint is an API key's last four
	// characters. The key itself is never sent.
	Name    string `json:"name,omitempty"`
	KeyHint string `json:"keyHint,omitempty"`
	// Color is the palette id the app tints the account with. No two accounts
	// of a provider share one while the palette has a free color.
	Color   string `json:"color,omitempty" enum:"red,orange,amber,green,teal,blue,violet,pink"`
	Email   string `json:"email,omitempty"`
	Plan    string `json:"plan,omitempty"`
	Default bool   `json:"default"`
	// SignedIn is a subscription sign-in; LoggedIn is any login the CLI
	// launches with, an API key included.
	SignedIn  bool       `json:"signedIn"`
	LoggedIn  bool       `json:"loggedIn"`
	CreatedAt *time.Time `json:"createdAt,omitempty"`
	// Problem is the error text of a failed identity or limits check, kept as
	// detail; ProblemKind says what failed, for the app's own wording.
	Problem     string                         `json:"problem,omitempty"`
	ProblemKind domain.AgentAccountProblemKind `json:"problemKind,omitempty" enum:"slow,rate_limited,unavailable,cli_missing,other_login,other_org,sign_in_expired,no_access,cli_outdated,renewal_pending"`
	Limits      *domain.AgentAccountLimits     `json:"limits,omitempty"`
	SameLoginAs string                         `json:"sameLoginAs,omitempty"`
	OrgID       string                         `json:"orgId,omitempty"`
	OrgName     string                         `json:"orgName,omitempty"`
	// Refreshing marks an old reading that a new one is about to replace: ask again soon.
	Refreshing bool `json:"refreshing,omitempty"`
}

// AgentAccountsResponse is the body of GET /agents/accounts.
type AgentAccountsResponse struct {
	Accounts []AgentAccountResponse `json:"accounts"`
}

// StartAgentAccountLoginRequest asks to add an account of a provider. Without
// a method, the CLI's own sign-in runs in a terminal; with one, it runs in the
// background and the app follows it as a UI login (its authOperationId). A
// setup token is saved at once.
type StartAgentAccountLoginRequest struct {
	Provider domain.AgentAccountProvider `json:"provider" enum:"claude,codex,agy,opencode,grok"`
	// Method is the sign-in method; Secret its credential when it takes one
	// (a setup token, an OpenAI API key or access token).
	Method string `json:"method,omitempty" enum:"browser,console,sso,setup_token,device_code,api_key,access_token,cloud_project"`
	Secret string `json:"secret,omitempty"`
	// Name labels a new account that has no email of its own.
	Name string `json:"name,omitempty"`
}

// SignInAgentAccountAgainRequest picks how a saved account signs in again,
// with a method that makes its own kind of account. An empty body opens the
// CLI's own sign-in in a terminal.
type SignInAgentAccountAgainRequest struct {
	Method string `json:"method,omitempty" enum:"browser,console,sso,setup_token,device_code,api_key,access_token,cloud_project"`
	Secret string `json:"secret,omitempty"`
}

// AddAgentAccountAPIKeyRequest adds an account that launches the provider's
// CLI with an API key. The key is checked with the provider before it is saved.
type AddAgentAccountAPIKeyRequest struct {
	Provider domain.AgentAccountProvider `json:"provider" enum:"claude"`
	// Name labels the account; empty shows a default label.
	Name   string `json:"name,omitempty"`
	APIKey string `json:"apiKey"`
	// Color is a palette id no other account of the provider uses; empty takes
	// the first free one.
	Color string `json:"color,omitempty" enum:",red,orange,amber,green,teal,blue,violet,pink"`
}

// UpdateAgentAccountRequest changes an account's name and color. A missing
// field is left as it is; an empty name falls back to the email, and an empty
// color takes the first free one. A color another account of the provider uses
// is a 409 AGENT_ACCOUNT_COLOR_TAKEN.
type UpdateAgentAccountRequest struct {
	Name  *string `json:"name,omitempty"`
	Color *string `json:"color,omitempty" enum:",red,orange,amber,green,teal,blue,violet,pink"`
}

// ReplaceAgentAccountAPIKeyRequest saves a new key for an API key account.
type ReplaceAgentAccountAPIKeyRequest struct {
	APIKey string `json:"apiKey"`
}

// StartAgentAccountLoginResponse is a sign-in running in a terminal.
type StartAgentAccountLoginResponse struct {
	// OperationID verifies or cancels the sign-in; empty when Account is set.
	OperationID string                      `json:"operationId,omitempty"`
	Provider    domain.AgentAccountProvider `json:"provider" enum:"claude,codex,agy,opencode,grok"`
	// ShellTerminal is a sign-in running in a terminal. AuthOperationID is one
	// running in the background, read and answered through the harness's
	// /auth/operations routes. Account is the account a setup token saved.
	ShellTerminal   *CodexAccountLoginTerminalResponse `json:"shellTerminal,omitempty"`
	AuthOperationID string                             `json:"authOperationId,omitempty"`
	Account         *AgentAccountResponse              `json:"account,omitempty"`
}

// VerifyAgentAccountLoginResponse is how a sign-in stands. A duplicate login
// is refused and its account names the existing one.
type VerifyAgentAccountLoginResponse struct {
	Status  agentaccounts.LoginStatus `json:"status" enum:"waiting,complete,duplicate,mismatch,not_subscription"`
	Account *AgentAccountResponse     `json:"account,omitempty"`
}

// ConsumeAgentAccountResetCreditRequest spends one Codex usage-limit reset.
type ConsumeAgentAccountResetCreditRequest struct {
	IdempotencyKey string `json:"idempotencyKey" minLength:"1" maxLength:"128"`
}

// ConsumeAgentAccountResetCreditResponse is what the provider did.
type ConsumeAgentAccountResetCreditResponse struct {
	Outcome domain.CodexResetCreditOutcome `json:"outcome" enum:"reset,already_redeemed,nothing_to_reset"`
}

// AgentAccountUsageResponse is each account's usage in AO sessions.
type AgentAccountUsageResponse struct {
	Days  int                    `json:"days"`
	Usage []AgentAccountUsageRow `json:"usage"`
}

// AgentAccountUsageRow is one account's totals, per day and per model.
type AgentAccountUsageRow struct {
	AccountID    string                     `json:"accountId"`
	InputTokens  int64                      `json:"inputTokens"`
	OutputTokens int64                      `json:"outputTokens"`
	CostNanos    int64                      `json:"costNanos"`
	Daily        []AgentAccountUsageDay     `json:"daily"`
	Models       []AgentAccountUsageByModel `json:"models"`
}

// AgentAccountUsageDay is one UTC day of an account's usage.
type AgentAccountUsageDay struct {
	Day       string `json:"day"`
	Tokens    int64  `json:"tokens"`
	CostNanos int64  `json:"costNanos"`
}

// AgentAccountUsageByModel is one model's share of an account's usage.
type AgentAccountUsageByModel struct {
	Model     string `json:"model"`
	Tokens    int64  `json:"tokens"`
	CostNanos int64  `json:"costNanos"`
}

// SessionAgentAccountsResponse is the account a session uses per provider.
type SessionAgentAccountsResponse struct {
	Claude   string `json:"claude,omitempty"`
	Codex    string `json:"codex,omitempty"`
	Agy      string `json:"agy,omitempty"`
	Opencode string `json:"opencode,omitempty"`
}

// SwitchSessionAgentAccountRequest moves a session to another account.
type SwitchSessionAgentAccountRequest struct {
	AccountID string `json:"accountId" minLength:"1"`
	// StopTurn cancels a turn in progress, for an agent stuck waiting on the old
	// account's limit. Otherwise the move waits for the turn to finish.
	StopTurn bool `json:"stopTurn,omitempty"`
	// ResumeUsageLimit says the caller resumes the request a usage limit stopped
	// once the move completes: queued messages wait for it on the new account. With
	// no such request the move is refused.
	ResumeUsageLimit bool `json:"resumeUsageLimit,omitempty"`
}

// SetNextAgentAccountRequest picks the account the session uses once it switches
// to another agent.
type SetNextAgentAccountRequest struct {
	// Harness is the agent the session will switch to, not the one it runs now.
	Harness   string `json:"harness" minLength:"1"`
	AccountID string `json:"accountId" minLength:"1"`
}

// SessionImportRequest carries opaque handles returned by the local preview.
type SessionImportRequest struct {
	IDs []string `json:"ids" minItems:"1" maxItems:"500"`
}

// SessionImportResponse retains an outcome for every selected history.
type SessionImportResponse struct {
	Results []sessionimport.Result `json:"results"`
}

// DictationStatusResponse reports local model readiness.
type DictationStatusResponse = dictation.Status

// DictationRequest changes a catalog model, releases it, cancels its installation, or sets the shared language.
type DictationRequest struct {
	Action   string `json:"action" enum:"install,select,delete,cancel,unload,language"`
	Model    string `json:"model,omitempty"`
	Language string `json:"language,omitempty"`
	IfUnset  bool   `json:"ifUnset,omitempty"`
}

// SessionForkOptionsResponse is the body of GET /sessions/{sessionId}/fork-options.
type SessionForkOptionsResponse struct {
	Allowed       bool                `json:"allowed"`
	Refusal       *SessionForkRefusal `json:"refusal,omitempty"`
	SuggestedName string              `json:"suggestedName,omitempty"`
	// AnyTurn is true when every finished turn can be forked.
	AnyTurn bool `json:"anyTurn,omitempty"`
	// ForkedFrom is set when this session is itself a fork.
	ForkedFrom *SessionForkOrigin `json:"forkedFrom,omitempty"`
	// Forks are the sessions forked from this one.
	Forks []SessionForkSummary `json:"forks,omitempty"`
	// SourcePRs are a fork's original's pull requests, shown read-only.
	SourcePRs []SessionForkSourcePR `json:"sourcePRs,omitempty"`
}

// SessionForkSummary is one session forked from another.
type SessionForkSummary struct {
	SessionID domain.SessionID `json:"sessionId"`
	Title     string           `json:"title"`
	Exists    bool             `json:"exists"`
}

// SessionForkSourcePR is one of a fork's original's pull requests.
type SessionForkSourcePR struct {
	URL    string `json:"url"`
	Number int    `json:"number"`
	Merged bool   `json:"merged"`
	Closed bool   `json:"closed"`
}

// SessionForkRefusal says why a session can't be forked right now.
type SessionForkRefusal struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// SessionForkOrigin is the session a fork was copied from.
type SessionForkOrigin struct {
	SessionID    domain.SessionID `json:"sessionId"`
	Title        string           `json:"title"`
	TurnID       string           `json:"turnId,omitempty"`
	SourceExists bool             `json:"sourceExists"`
	// TextHandoff is true when the fork's agent couldn't copy the original's
	// conversation and was given it as text instead.
	TextHandoff bool `json:"textHandoff,omitempty"`
}

// ForkSessionRequest is the body of POST /sessions/{sessionId}/fork.
type ForkSessionRequest struct {
	// ClientRequestID makes a retried click return the same fork.
	ClientRequestID string `json:"clientRequestId" minLength:"1"`
	// TurnID forks the session as it was at that turn. Empty forks the
	// latest finished turn.
	TurnID string `json:"turnId,omitempty"`
}

// ForkSessionResponse is the body of POST /sessions/{sessionId}/fork.
type ForkSessionResponse struct {
	SessionID   domain.SessionID `json:"sessionId"`
	URL         string           `json:"url,omitempty" description:"Web address that opens the new session in the Orchestrator app on a computer or phone, or offers to install it."`
	DisplayName string           `json:"displayName"`
}

// AccessGrantResponse is what a caller may do. No projects means every project.
type AccessGrantResponse struct {
	Level     string     `json:"level" enum:"read,operate,manage" description:"read looks, operate also runs work, manage also changes setup and deletes."`
	Projects  []string   `json:"projects,omitempty" description:"Project ids the grant is limited to. Empty means every project."`
	ExpiresAt *time.Time `json:"expiresAt,omitempty"`
	Ended     bool       `json:"ended,omitempty" description:"True when the grant has expired."`
}

// WhoamiResponse is who the daemon resolved the caller to be.
type WhoamiResponse struct {
	Kind  string               `json:"kind" enum:"user,session,token,device" description:"user is a caller on this machine with no token. A session is named by its own header, which is not a proof."`
	ID    string               `json:"id,omitempty"`
	Name  string               `json:"name,omitempty" description:"The token name."`
	Grant *AccessGrantResponse `json:"grant,omitempty"`
}

// AccessActionResponse is one catalog action.
type AccessActionResponse struct {
	ID      string `json:"id"`
	Level   string `json:"level" enum:"read,operate,manage" description:"The lowest grant level that reaches the action."`
	Method  string `json:"method"`
	Path    string `json:"path"`
	Summary string `json:"summary,omitempty"`
	Allowed bool   `json:"allowed" description:"Whether the caller's grant reaches the action's level. Project limits are checked on the call."`
}

// ListAccessActionsResponse is the action catalog.
type ListAccessActionsResponse struct {
	Actions []AccessActionResponse `json:"actions"`
}

// AccessActionDetailResponse is one catalog action with its input shape.
type AccessActionDetailResponse struct {
	AccessActionResponse
	Parameters []map[string]any `json:"parameters" description:"The path and query parameters, as OpenAPI parameter objects."`
	Body       map[string]any   `json:"body,omitempty" description:"The JSON body schema, when the action takes a body."`
}

// AccessActionEnvelope wraps one catalog action.
type AccessActionEnvelope struct {
	Action AccessActionDetailResponse `json:"action"`
}

// AccessActionIDParam is the catalog action path parameter.
type AccessActionIDParam struct {
	ActionID string `path:"actionId" description:"Catalog action id, for example session.spawn."`
}

// AccessCheckRequest names a call to judge without running it.
type AccessCheckRequest struct {
	Method string         `json:"method" description:"HTTP method of the call."`
	Path   string         `json:"path" description:"Path of the call, with its query string when it has one."`
	Body   map[string]any `json:"body,omitempty" description:"JSON body of the call. Only the field that names its project or session is read."`
}

// AccessCheckTarget is what a checked call would act on.
type AccessCheckTarget struct {
	Session string `json:"session,omitempty"`
	Project string `json:"project,omitempty" description:"Left out when the caller's grant does not reach this project."`
}

// AccessCheckResponse says whether the caller may run a call. Nothing was run.
type AccessCheckResponse struct {
	Action  string             `json:"action,omitempty" description:"Catalog action id. Empty for a route outside the catalog."`
	Level   string             `json:"level,omitempty" enum:"read,operate,manage" description:"Level the action needs."`
	Grant   string             `json:"grant,omitempty" enum:"read,operate,manage" description:"Level of the caller's grant. Empty when the caller has no limit."`
	Target  *AccessCheckTarget `json:"target,omitempty"`
	Allowed bool               `json:"allowed"`
	Reason  string             `json:"reason,omitempty" enum:"not_in_catalog,level,project" description:"Why the call is refused."`
	Message string             `json:"message,omitempty"`
}

// AccessTokenResponse is one agent token. The secret is never returned after creation.
type AccessTokenResponse struct {
	ID         string              `json:"id"`
	Name       string              `json:"name"`
	Grant      AccessGrantResponse `json:"grant"`
	CreatedAt  time.Time           `json:"createdAt"`
	LastUsedAt *time.Time          `json:"lastUsedAt,omitempty"`
}

// ListAccessTokensResponse lists the agent tokens of this machine.
type ListAccessTokensResponse struct {
	Tokens []AccessTokenResponse `json:"tokens"`
}

// CreateAccessTokenRequest makes a named agent token at a level.
type CreateAccessTokenRequest struct {
	Name      string     `json:"name" minLength:"1" maxLength:"64"`
	Level     string     `json:"level" enum:"read,operate,manage"`
	Projects  []string   `json:"projects,omitempty"`
	ExpiresAt *time.Time `json:"expiresAt,omitempty"`
}

// CreateAccessTokenResponse returns the new token and its secret, shown once.
type CreateAccessTokenResponse struct {
	Token  AccessTokenResponse `json:"token"`
	Secret string              `json:"secret"`
}

// AccessTokenIDParam is the agent token path parameter.
type AccessTokenIDParam struct {
	TokenID string `path:"tokenId" description:"Agent token id or name."`
}

// BrowserRemoteCommandRequest is one raw agent-browser command for this
// host's self-hosted agent browser.
type BrowserRemoteCommandRequest struct {
	SessionID domain.SessionID  `json:"sessionId" required:"true"`
	Args      []string          `json:"args" required:"true" description:"agent-browser arguments, e.g. [\"click\", \"@e2\"]."`
	Files     map[string]string `json:"files,omitempty" description:"Uploaded files by path, base64."`
}

// BrowserRemoteCommandResponse is the agent browser's reply.
type BrowserRemoteCommandResponse struct {
	Output string            `json:"output"`
	Error  string            `json:"error,omitempty"`
	Files  map[string]string `json:"files,omitempty" description:"Files the command wrote, by path, base64."`
}

// MovePreviewResponse is what a move to AO Cloud would push now: the branch
// and the uncommitted paths its WIP commit would carry.
type MovePreviewResponse struct {
	Branch        string             `json:"branch"`
	DefaultBranch string             `json:"defaultBranch,omitempty" description:"The repository's default branch: the project's configured one, else origin's. Absent when neither is known."`
	Changes       []MoveChange       `json:"changes"`
	Repositories  []MovePreviewRepo  `json:"repositories,omitempty" description:"Every repository the move carries, the main one first, for a session of several."`
	Withheld      []string           `json:"withheld,omitempty" description:"Secret environment files (.env, .env.<name>, not .env.example) with changes the move leaves out. They stay on this computer and never reach origin or Orchestrator Cloud."`
	Transcript    MoveTranscriptInfo `json:"transcript"`
	// Artifacts are outside the worktree, so a move carries none of them.
	Artifacts   *domain.ArtifactTotals `json:"artifacts,omitempty" description:"The session's artifact files, which stay on this computer. Absent when they cannot be read."`
	Cancellable bool                   `json:"cancellable,omitempty" description:"cancelSessionMove can cancel this session's move."`
}

// MovePreviewQuery asks about a session of several repositories.
type MovePreviewQuery struct {
	Repositories bool `query:"repositories,omitempty" description:"True when the caller carries every repository of the session. Without it a session of several is refused with MOVE_UNSUPPORTED_PROJECT."`
}

// MovePreviewRepo is one repository a move of several would carry.
type MovePreviewRepo struct {
	RepoKey       string `json:"repoKey" description:"Lower-case github.com/<owner>/<name>."`
	URL           string `json:"url"`
	Directory     string `json:"directory" description:"The folder the session has it in."`
	Main          bool   `json:"main,omitempty"`
	DefaultBranch string `json:"defaultBranch,omitempty"`
	Changed       bool   `json:"changed" description:"The move pushes its branch. One with nothing its origin lacks goes by its commit alone."`
}

// MoveTranscriptInfo says whether a move would carry the agent's conversation
// to AO Cloud, which resumes it, or only the handoff note.
type MoveTranscriptInfo struct {
	Bytes              int64  `json:"bytes" description:"The transcript and the subagent transcripts and saved tool output that move with it."`
	Subagents          int    `json:"subagents,omitempty" description:"Subagent transcripts that move with the conversation."`
	Unavailable        string `json:"unavailable,omitempty" enum:"unsupported,not_found,too_large" description:"Why the conversation would not move: an agent AO Cloud cannot resume, no saved conversation, or over 64 MiB (or AO Cloud's 32 MiB upload limit once gzipped)."`
	SidecarUnavailable string `json:"sidecarUnavailable,omitempty" enum:"too_large" description:"The sidecar folder is over AO Cloud's limits, so the transcript moves without it."`
}

// MoveTranscriptResponse is a stopped session's agent conversation for AO Cloud.
type MoveTranscriptResponse struct {
	AgentSessionID string `json:"agentSessionId"`
	TranscriptGzip []byte `json:"transcriptGzip" description:"The transcript, gzipped and base64-encoded, with this machine's working directory (and Claude Code's project folder) replaced by placeholders AO Cloud's worker fills in."`
	SidecarGzip    []byte `json:"sidecarGzip,omitempty" description:"The transcript's sidecar folder (subagent transcripts, saved tool output) as a gzipped tar, base64-encoded, paths replaced the same way. Absent when there is none or it is over 64 MiB."`
	SidecarOmitted string `json:"sidecarOmitted,omitempty" enum:"too_large,unreadable" description:"Why the conversation's sidecar folder stays on this computer, when it does."`
}

// MoveChange is one uncommitted path a move would push.
type MoveChange struct {
	Path   string `json:"path"`
	Status string `json:"status" enum:"added,modified,deleted"`
	// Untracked marks an added file git did not track, which the user may not
	// expect the move to commit and push.
	Untracked  bool   `json:"untracked,omitempty"`
	Repository string `json:"repository,omitempty"`
}

// MoveExportRequest asks this machine to push a stopped session for a move to
// AO Cloud.
type MoveExportRequest struct {
	// MoveID identifies one move across every call; the app reuses it on retry.
	MoveID string `json:"moveId" minLength:"1" maxLength:"64" pattern:"^[A-Za-z0-9._-]+$"`
	// SourceLabel is this machine's name as the user knows it, for the note
	// and the WIP commit.
	SourceLabel string `json:"sourceLabel,omitempty" maxLength:"100"`
	// ArtifactsCopied says the app copies the session's artifact files to
	// Orchestrator Cloud too, so the handoff note does not say they stay here.
	ArtifactsCopied bool `json:"artifactsCopied,omitempty"`
	Repositories    bool `json:"repositories,omitempty"`
}

// MoveArtifactsResponse lists a session's artifact files for a move.
type MoveArtifactsResponse struct {
	Files []MoveArtifactFile `json:"files"`
}

// MoveArtifactFile is one artifact file of a session that moves.
type MoveArtifactFile struct {
	Path       string    `json:"path" description:"Relative to the session's artifact directory, with / between folders."`
	Size       int64     `json:"size"`
	ModifiedAt time.Time `json:"modifiedAt"`
	Registered bool      `json:"registered" description:"The agent registered the file, or a bundle that holds it, as a deliverable."`
}

// MoveExportResponse is the pushed session: the manifest and handoff note
// AO Cloud starts it from.
type MoveExportResponse struct {
	Manifest    sessionsvc.MoveManifest `json:"manifest"`
	HandoffNote string                  `json:"handoffNote"`
	Changes     int                     `json:"changes"`
	Submodules  []string                `json:"submodules,omitempty"`
	Artifacts   *domain.ArtifactTotals  `json:"artifacts,omitempty" description:"The session's artifact files, which stay on this computer. Absent when they cannot be read."`
}

// MoveImportRequest starts a session AO Cloud pushed in one of this machine's
// projects. Its body is the control plane's move/export response plus the
// project and move id.
type MoveImportRequest struct {
	ProjectID   string                  `json:"projectId" minLength:"1"`
	MoveID      string                  `json:"moveId" minLength:"1" maxLength:"64" pattern:"^[A-Za-z0-9._-]+$"`
	Manifest    sessionsvc.MoveManifest `json:"manifest"`
	HandoffNote string                  `json:"handoffNote,omitempty"`
	// Transcript is the agent's conversation from Orchestrator Cloud's
	// move/export; the session resumes it instead of the note.
	Transcript *MoveImportTranscript `json:"transcript,omitempty"`
	// Artifacts are the session's artifact files, which the app downloaded to
	// this move's folder in the data directory first.
	Artifacts []MoveImportArtifact `json:"artifacts,omitempty"`
}

// MoveImportArtifact is an artifact file that moved here with its session.
type MoveImportArtifact struct {
	Path       string `json:"path" minLength:"1"`
	Registered bool   `json:"registered,omitempty"`
}

// MoveImportTranscript is an agent conversation an Orchestrator Cloud sandbox kept.
type MoveImportTranscript struct {
	AgentSessionID string `json:"agentSessionId" minLength:"1" maxLength:"80" pattern:"^[A-Za-z0-9_-]+$"`
	ProjectDir     string `json:"projectDir" minLength:"1" description:"The folder the transcript was in on Orchestrator Cloud. For Claude Code its paths, and the sandbox's working directory, become this machine's."`
	TranscriptGzip []byte `json:"transcriptGzip" description:"The transcript, gzipped and base64-encoded."`
	SidecarGzip    []byte `json:"sidecarGzip,omitempty" description:"The transcript's sidecar folder as a gzipped tar, base64-encoded."`
}

// MoveTargetsQuery names the repository and branch a session from
// Orchestrator Cloud would move into.
type MoveTargetsQuery struct {
	RepoKey []string `query:"repoKey" required:"true" description:"The repository's key, lower-case github.com/<owner>/<name>; repeated for a session of several, which lists the workspace projects with exactly those."`
	Branch  string   `query:"branch" required:"true" description:"The branch the session continues on."`
}

// MoveTargetsResponse lists the projects here a session from Orchestrator
// Cloud could move into.
type MoveTargetsResponse struct {
	Targets      []MoveTargetView `json:"targets"`
	Repositories bool             `json:"repositories,omitempty" description:"Every repoKey was taken into account."`
	Cancellable  bool             `json:"cancellable,omitempty" description:"cancelSessionMoveHere can cancel a move to this computer."`
}

// MoveTargetView is one project; refusal says why the session cannot move into it.
type MoveTargetView struct {
	ProjectID string       `json:"projectId"`
	Name      string       `json:"name"`
	Path      string       `json:"path"`
	Refusal   *MoveRefusal `json:"refusal,omitempty"`
}

// MoveCloneRequest clones a moving session's repositories and adds them as a project.
type MoveCloneRequest struct {
	MoveID              string   `json:"moveId" minLength:"1" maxLength:"64" pattern:"^[A-Za-z0-9._-]+$"`
	RemoteURL           string   `json:"remoteUrl" minLength:"1"`
	DestinationParent   string   `json:"destinationParent" minLength:"1" description:"The folder to clone into."`
	WorkspaceRemoteURLs []string `json:"workspaceRemoteUrls,omitempty" description:"The other repositories of a session of several, which become one workspace project."`
	Name                string   `json:"name,omitempty" description:"The workspace project's name; required with workspaceRemoteUrls."`
}

// MoveCloneResponse names the project, once it is there.
type MoveCloneResponse struct {
	ProjectID string `json:"projectId,omitempty" description:"Absent while the clone still runs: the same request asked again waits for that clone. It goes on when nobody asks."`
}

// MoveProgressQuery names the move.
type MoveProgressQuery struct {
	MoveID string `query:"moveId" required:"true" minLength:"1"`
}

// MoveProgressResponse is the git work a move has running on this computer.
type MoveProgressResponse struct {
	Repositories []MoveRepositoryProgress `json:"repositories" description:"The repositories being cloned, fetched or pushed; empty when none is."`
}

// MoveRepositoryProgress is how far a move is with one repository here.
type MoveRepositoryProgress struct {
	Repository string `json:"repository" description:"The repository as owner/name."`
	Done       bool   `json:"done,omitempty"`
	Phase      string `json:"phase,omitempty" enum:"enumerating_objects,counting_objects,compressing_objects,receiving_objects,writing_objects,resolving_deltas,updating_files,filtering_content,retrying" description:"What git does now; absent until its remote answers."`
	Percent    *int   `json:"percent,omitempty" minimum:"0" maximum:"100"`
	Bytes      int64  `json:"bytes,omitempty" minimum:"0" description:"What this step has moved so far, when git says."`
	Attempt    int    `json:"attempt,omitempty" minimum:"1" description:"The try a clone is at."`
}

// MoveRefusal is why a move cannot happen, as the dialog shows it.
type MoveRefusal struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// MoveImportResponse is the new session. Warnings list what did not carry
// over, such as a pull request this machine could not claim.
type MoveImportResponse struct {
	Session                SessionView `json:"session"`
	Warnings               []string    `json:"warnings,omitempty"`
	ConversationIncomplete bool        `json:"conversationIncomplete,omitempty" description:"The conversation, or its subagent transcripts and saved tool output, came with the move but was not placed here. The source holds the only full copy, so keep it."`
	ArtifactsMissing       []string    `json:"artifactsMissing,omitempty" description:"The paths in the request's artifacts the session does not have here."`
}

// MoveCompleteRequest records the AO Cloud session the session moved to.
type MoveCompleteRequest struct {
	MoveID    string `json:"moveId" minLength:"1" maxLength:"64"`
	OrgID     string `json:"orgId" minLength:"1"`
	SessionID string `json:"sessionId" minLength:"1"`
}

// MoveAbandonRequest ends a move to AO Cloud that this machine will not
// finish, without starting the agent.
type MoveAbandonRequest struct {
	MoveID string `json:"moveId" minLength:"1" maxLength:"64"`
}

// MoveAbandonResponse says whether the move was still in progress here.
type MoveAbandonResponse struct {
	Ended bool `json:"ended" description:"True when the move was in progress and is now over; false when it had already ended or another move is in progress."`
}

// MoveCancelRequest cancels a move the person no longer wants.
type MoveCancelRequest struct {
	MoveID string `json:"moveId" minLength:"1" maxLength:"64"`
}

// MoveCompleteResponse is the archived source session with its movedTo set.
type MoveCompleteResponse struct {
	Session SessionView `json:"session"`
}

// DevicePlatformStatus says whether this machine can run a platform's
// simulators or emulators, and why not.
type DevicePlatformStatus struct {
	Platform  string `json:"platform" enum:"ios,android"`
	Available bool   `json:"available"`
	Reason    string `json:"reason,omitempty"`
	Phones    bool   `json:"phones,omitempty" description:"Set when only connected phones can be used: adb is installed but the emulator tools are not."`
	CanCreate bool   `json:"canCreate,omitempty" description:"Set when opening with own can make a new simulator or emulator of this platform."`
}

// DeviceSummary is one iOS Simulator, Android Emulator or connected phone.
type DeviceSummary struct {
	ID       string `json:"id" description:"Simulator UDID, emulator serial (AVD name while stopped) or phone serial."`
	Name     string `json:"name"`
	Platform string `json:"platform" enum:"ios,android"`
	Version  string `json:"version,omitempty"`
	Booted   bool   `json:"booted"`
	Physical bool   `json:"physical,omitempty" description:"A real phone connected to this machine, not a simulator or emulator."`
	Problem  string `json:"problem,omitempty" enum:"unauthorized,offline,disconnected,no_permission" description:"Why a connected phone cannot be used right now: USB debugging not allowed yet, adb cannot reach it, it is no longer connected, or Linux does not let this user open it (no udev rule)."`
	Wireless bool   `json:"wireless,omitempty" description:"A connected phone reached over Wireless debugging rather than a cable."`
	MadeFor  string `json:"madeFor,omitempty" description:"In the device list: the session Orchestrator made this simulator or emulator for. Opening with own answers that session with it."`
}

// WirelessPairingView is a QR code an Android phone scans to pair over Wireless
// debugging, and how pairing with it goes.
type WirelessPairingView struct {
	ID        string         `json:"id"`
	QR        string         `json:"qr" description:"Text to show as a QR code, for the phone's Developer options > Wireless debugging > Pair device with QR code."`
	State     string         `json:"state" enum:"waiting,pairing,connecting,connected,failed,expired" description:"waiting for the phone to scan the code, pairing with it, waiting for it to connect, done, failed (message says why), or no scan in time."`
	Message   string         `json:"message,omitempty"`
	ExpiresAt time.Time      `json:"expiresAt" description:"When the code stops working if no phone scanned it."`
	Device    *DeviceSummary `json:"device,omitempty" description:"The phone, once it connected."`
}

// WirelessPairingResponse wraps one wireless pairing.
type WirelessPairingResponse struct {
	Pairing WirelessPairingView `json:"pairing"`
}

// WirelessPairingIDParam names a wireless pairing.
type WirelessPairingIDParam struct {
	PairingID string `path:"pairingId" description:"Wireless pairing identifier."`
}

// DeviceAgentControl is the agent-device invocation pinned to a session's
// device: run Command with a subcommand, then Args.
type DeviceAgentControl struct {
	Command string   `json:"command"`
	Args    []string `json:"args"`
}

// DeviceLease is the device a session holds.
type DeviceLease struct {
	SessionID   domain.SessionID   `json:"sessionId"`
	Provider    string             `json:"provider" description:"Provider serving the device, e.g. local."`
	Device      DeviceSummary      `json:"device"`
	Reason      string             `json:"reason" description:"Why the resolver picked this provider."`
	AgentDevice DeviceAgentControl `json:"agentDevice"`
	OpenedAt    time.Time          `json:"openedAt"`
	Suspended   bool               `json:"suspended,omitempty" description:"The device was shut down after going unused, to free memory. The lease still holds it; opening it (or the agent's next command) starts it again."`
	Starting    bool               `json:"starting,omitempty" description:"AO is booting the device now."`
}

// DeviceStatusResponse is the body of GET /api/v1/devices.
type DeviceStatusResponse struct {
	Available bool                   `json:"available" description:"Always true. Phone apps released before devices left Developer mode show them only when it is."`
	Enabled   bool                   `json:"enabled" description:"Whether the user turned device support on."`
	State     string                 `json:"state" enum:"off,installing,ready,error"`
	Error     string                 `json:"error,omitempty"`
	Platforms []DevicePlatformStatus `json:"platforms"`
	Devices   []DeviceSummary        `json:"devices"`
	Leases    []DeviceLease          `json:"leases"`
}

// DeviceStatusQuery narrows the device status to what a viewer needs.
type DeviceStatusQuery struct {
	Summary bool `query:"summary,omitempty" description:"When true, skip platform availability and the device list (both empty), which take the device tools most of a second to answer: enough to tell whether device support is on."`
}

// StorageItem is one thing on this computer's disk its user can delete.
type StorageItem struct {
	Kind         string     `json:"kind" enum:"simulator,emulator,session,build" description:"session is the installed packages and app builds in a session's folder. build is a debug app saved for a project's sessions, named by its platform."`
	ID           string     `json:"id"`
	Name         string     `json:"name"`
	Detail       string     `json:"detail,omitempty" description:"A device's OS version, or the id of a session's or build's project."`
	Bytes        *int64     `json:"bytes,omitempty" description:"What deleting it frees. Absent until measured."`
	UsedAt       *time.Time `json:"usedAt,omitempty"`
	State        string     `json:"state" enum:"free,in_use,running" description:"Only a free item can be deleted."`
	SessionID    string     `json:"sessionId,omitempty" description:"The session that holds the device, else the one it was made for."`
	SessionTitle string     `json:"sessionTitle,omitempty"`
	Ended        bool       `json:"ended,omitempty" description:"The files of a session that ended."`
	DeletesAt    *time.Time `json:"deletesAt,omitempty" description:"When Orchestrator deletes a device it made for a session that ended."`
}

// StorageResponse is the body of GET /api/v1/storage.
type StorageResponse struct {
	FreeBytes  int64             `json:"freeBytes" description:"0 when it cannot be read."`
	TotalBytes int64             `json:"totalBytes"`
	Measuring  bool              `json:"measuring" description:"Session folders are still being measured: read again shortly."`
	Items      []StorageItem     `json:"items"`
	Errors     map[string]string `json:"errors" description:"Why the items of a kind could not be read, by kind."`
}

// StorageDeleteRequest names the item to delete.
type StorageDeleteRequest struct {
	Kind string `json:"kind" enum:"simulator,emulator,session,build"`
	ID   string `json:"id"`
}

// SessionDeviceResponse carries a session's lease, null when it has none.
type SessionDeviceResponse struct {
	Lease *DeviceLease `json:"lease" description:"The lease asked for: of the platform named, the session's only one, or the most recently opened of two."`
	// Leases is every device the session holds, at most one per platform,
	// oldest first. Set by GET; actions answer with the lease they acted on.
	Leases []DeviceLease `json:"leases,omitempty" description:"Every device the session holds (at most one per platform), oldest first. Set when reading the session's device."`
	// Build and DevServer are what an install or launch did with them.
	Build     *DeviceBuild     `json:"build,omitempty" description:"The build an install used. Set when installing."`
	DevServer *DeviceDevServer `json:"devServer,omitempty" description:"The dev server a launch pointed the app at. Set when launching with devServerPort."`
}

// DeviceBuild is what an install did with a build saved for other sessions.
type DeviceBuild struct {
	Reused    bool       `json:"reused" description:"The app was one saved from an earlier install."`
	SavedAt   *time.Time `json:"savedAt,omitempty" description:"When the reused app was saved."`
	Shared    bool       `json:"shared" description:"The app was saved for the project's other sessions."`
	NotShared string     `json:"notShared,omitempty" description:"Why an app that could have been saved was not."`
}

// DeviceDevServer is the dev server an app was pointed at.
type DeviceDevServer struct {
	Port      int  `json:"port"`
	Answering bool `json:"answering" description:"Something listens on the port."`
}

// DevicePlatformQuery names which of a session's devices a read means. Omitted,
// it is the session's only device, or the most recently opened of two.
type DevicePlatformQuery struct {
	Platform string `query:"platform,omitempty" enum:"ios,android" description:"Which of the session's devices: ios or android."`
}

// OpenSessionDeviceRequest narrows the device a session wants. Every field
// is optional: the resolver picks from the project and this machine. A
// session holds one device per platform, so opening the other platform adds
// one; with no platform named it reopens the session's only device.
type OpenSessionDeviceRequest struct {
	Platform string `json:"platform,omitempty" enum:"ios,android"`
	DeviceID string `json:"deviceId,omitempty" description:"Simulator UDID, emulator serial, or device name."`
	Own      bool   `json:"own,omitempty" description:"Open a simulator or emulator made for this session, making it if there is none."`
	Model    string `json:"model,omitempty" description:"Like own, for one of this model, such as iPhone 17 Pro or Pixel 9."`
}

// InstallSessionDeviceRequest installs a built app on the session's device, or
// with no path one the project saved from an earlier install.
type InstallSessionDeviceRequest struct {
	Platform string `json:"platform,omitempty" enum:"ios,android" description:"Which of the session's devices; required when it holds one of each."`
	Path     string `json:"path,omitempty" description:"Absolute path to a .app bundle (iOS) or .apk (Android). Without it, the build saved for this fingerprint is installed."`
	// Fingerprint and Toolchain say which saved build fits.
	Fingerprint string `json:"fingerprint,omitempty" description:"Expo fingerprint of the app's native code for the device's platform. Required without a path."`
	Toolchain   string `json:"toolchain,omitempty" description:"Xcode build version that makes the session's iOS apps, such as 27C47."`
	Private     bool   `json:"private,omitempty" description:"Do not save this build for the project's other sessions."`
}

// LaunchSessionDeviceRequest starts an installed app.
type LaunchSessionDeviceRequest struct {
	Platform string `json:"platform,omitempty" enum:"ios,android" description:"Which of the session's devices; required when it holds one of each."`
	AppID    string `json:"appId" minLength:"1" description:"Bundle identifier (iOS) or package name (Android)."`
	// DevServerPort is on this machine; the address is cleared when the device is released.
	DevServerPort int `json:"devServerPort,omitempty" minimum:"1" maximum:"65535" description:"Port of the app's dev server on this machine, for a debug app."`
}

// SetSessionDeviceQualityRequest sets how much the session's device stream costs the link.
type SetSessionDeviceQualityRequest struct {
	Platform string `json:"platform,omitempty" enum:"ios,android" description:"Which of the session's devices (default: the only one, or the most recently opened)."`
	Quality  string `json:"quality" description:"high, balanced or low."`
}

// PressSessionDeviceButtonRequest presses a hardware button on the session's device.
type PressSessionDeviceButtonRequest struct {
	Platform string `json:"platform,omitempty" enum:"ios,android" description:"Which of the session's devices (default: the only one, or the most recently opened)."`
	Button   string `json:"button" description:"home, back or recents."`
}

// CloseSessionDeviceRequest releases the session's device.
type CloseSessionDeviceRequest struct {
	Platform string `json:"platform,omitempty" enum:"ios,android" description:"Which of the session's devices; required when it holds one of each."`
	Shutdown bool   `json:"shutdown,omitempty" description:"Also power the simulator or emulator off."`
}

// CanvasFrameIDParam names one frame on a session's design canvas.
type CanvasFrameIDParam struct {
	FrameID string `path:"frameId" description:"Frame identifier: lowercase letters, digits and hyphens."`
}

// CanvasFrame is one artboard on a session's design canvas: a self-contained
// HTML page at a place and size on an infinite board.
type CanvasFrame struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	X         int       `json:"x" description:"Left edge on the board, in CSS pixels."`
	Y         int       `json:"y" description:"Top edge on the board, in CSS pixels."`
	Width     int       `json:"width"`
	Height    int       `json:"height"`
	Revision  int       `json:"revision" description:"Counts the frame's writes; a view reloads the page when it changes."`
	UpdatedAt time.Time `json:"updatedAt"`
}

// CanvasResponse is a session's design canvas.
type CanvasResponse struct {
	Revision int             `json:"revision" description:"Counts every change to the canvas."`
	Frames   []CanvasFrame   `json:"frames"`
	Comments []CanvasComment `json:"comments" description:"Open comments the user pinned on frames, oldest first."`
}

// CanvasElementRef names the element inside a frame's page a comment is
// about, as the page reported it when the user picked it.
type CanvasElementRef struct {
	Selector string `json:"selector" description:"The element's path within the frame's page, from <body>: each tag with its 1-based place among same-tag siblings (body>main:1>h1:1)."`
	Tag      string `json:"tag"`
	Text     string `json:"text,omitempty" description:"The element's visible text, shortened."`
}

// CanvasComment is a note the user pinned on a frame.
type CanvasComment struct {
	ID        string            `json:"id"`
	FrameID   string            `json:"frameId"`
	X         int               `json:"x" description:"Where on the frame's page, in CSS pixels from its top-left."`
	Y         int               `json:"y"`
	Width     int               `json:"width,omitempty" description:"With height, the size of the area the comment marks, from x and y; absent for a spot."`
	Height    int               `json:"height,omitempty"`
	Element   *CanvasElementRef `json:"element,omitempty"`
	Text      string            `json:"text"`
	CreatedAt time.Time         `json:"createdAt"`
	Sent      bool              `json:"sent,omitempty" description:"The comment went to the agent in a chat message; until then the composer offers it as an attachment."`
}

// AddCanvasCommentRequest pins a comment on a frame.
type AddCanvasCommentRequest struct {
	FrameID string            `json:"frameId"`
	X       int               `json:"x"`
	Y       int               `json:"y"`
	Width   int               `json:"width,omitempty" description:"With height, marks an area from x and y instead of a spot."`
	Height  int               `json:"height,omitempty"`
	Element *CanvasElementRef `json:"element,omitempty"`
	Text    string            `json:"text" description:"The comment, 1-4000 characters."`
}

// AddCanvasCommentResponse is the canvas after the change and the new comment.
type AddCanvasCommentResponse struct {
	Canvas  CanvasResponse `json:"canvas"`
	Comment CanvasComment  `json:"comment"`
}

// ResolveCanvasCommentsRequest removes comments that have been dealt with.
type ResolveCanvasCommentsRequest struct {
	IDs []string `json:"ids"`
}

// CanvasFrameInput creates or updates one frame. Omitted fields keep the
// frame's value; a new frame needs title, width, height and html.
type CanvasFrameInput struct {
	ID     string  `json:"id,omitempty" description:"The frame to update, or the id for a new frame. Omit to create a frame named after its title."`
	Title  *string `json:"title,omitempty"`
	X      *int    `json:"x,omitempty" description:"Left edge on the board. A new frame without x and y fills a gap or grows the board into a compact grid."`
	Y      *int    `json:"y,omitempty"`
	Width  *int    `json:"width,omitempty" description:"Width in CSS pixels, 32-4096."`
	Height *int    `json:"height,omitempty" description:"Height in CSS pixels, 32-16384."`
	HTML   *string `json:"html,omitempty" description:"The frame's complete, self-contained HTML page, at most 2 MiB."`
	// BaseRevision guards a change made from a page read earlier.
	BaseRevision *int `json:"baseRevision,omitempty" description:"The frame revision this change was made from. The write is refused (409 CANVAS_FRAME_CHANGED) if the frame has been written since."`
}

// PutCanvasFramesRequest creates or updates frames in one change.
type PutCanvasFramesRequest struct {
	Frames []CanvasFrameInput `json:"frames"`
	// PlaceNew lets the canvas place every frame this change creates.
	PlaceNew bool `json:"placeNew,omitempty" description:"Ignore x and y on an entry that creates its frame, so the canvas places it. Each entry is checked against the frames present when it is applied: x and y move a frame that exists by then, including one an earlier entry of this change created."`
}

// PutCanvasFramesResponse is the canvas after the change and the frames it wrote.
type PutCanvasFramesResponse struct {
	Canvas CanvasResponse `json:"canvas"`
	IDs    []string       `json:"ids" description:"The written frames' ids, in request order."`
}

// DeleteCanvasFramesRequest removes frames from the canvas.
type DeleteCanvasFramesRequest struct {
	IDs []string `json:"ids"`
}

// CanvasFrameSourceResponse is a frame's page as the agent wrote it.
type CanvasFrameSourceResponse struct {
	HTML     string `json:"html"`
	Revision int    `json:"revision" description:"The frame revision this page belongs to."`
}

// ExportCanvasFramesRequest keeps frames as session artifacts.
type ExportCanvasFramesRequest struct {
	IDs []string `json:"ids"`
}

// ExportedCanvasFrame is one frame kept as an artifact file.
type ExportedCanvasFrame struct {
	FrameID string `json:"frameId"`
	Path    string `json:"path" description:"The file, relative to the session's artifact directory."`
	AbsPath string `json:"absPath" description:"The file's absolute path."`
}

// ExportCanvasFramesResponse lists the artifact files the frames were kept as.
type ExportCanvasFramesResponse struct {
	Files []ExportedCanvasFrame `json:"files"`
}

// PutWebhookRequest saves the webhook that receives every new notification.
type PutWebhookRequest struct {
	URL string `json:"url" description:"https URL, or http to this computer, that receives one POST per new notification." required:"true"`
	Key string `json:"key,omitempty" description:"Sent as Authorization: Bearer <key>. Never returned."`
}

// WebhookResponse describes the saved webhook without its path or key.
type WebhookResponse struct {
	Set    bool   `json:"set" description:"Whether a webhook is saved." required:"true"`
	Host   string `json:"host,omitempty" description:"The webhook URL's host."`
	HasKey bool   `json:"hasKey" description:"Whether a key is saved." required:"true"`
}

// WebhookTestResponse is the receiver's answer to one test event.
type WebhookTestResponse struct {
	OK     bool   `json:"ok" description:"The receiver answered 2xx." required:"true"`
	Status int    `json:"status" description:"The receiver's HTTP status, or 0 when it could not be reached." required:"true"`
	Error  string `json:"error,omitempty" description:"Why the request failed, without the URL."`
}

// AttentionClientIDParam is the {clientId} path parameter for /attention routes.
type AttentionClientIDParam struct {
	ClientID string `path:"clientId" description:"Random id the desktop app picks per launch, 1 to 128 characters."`
}

// ReportAttentionRequest is the body of PUT /api/v1/attention/{clientId}.
type ReportAttentionRequest struct {
	Attended      bool                    `json:"attended" description:"True while the person is using the desktop app: its window is focused and the computer has had recent input. False ends the lease at once."`
	TTLSeconds    int                     `json:"ttlSeconds,omitempty" description:"How long an attended lease lasts without renewal. Defaults to 75 and is capped at 120."`
	Notifications *AttentionNotifications `json:"notifications,omitempty" description:"Which of this daemon's notifications the desktop shows, following its notification settings. Phone pushes are held back only for those. Omitted: it shows every one."`

	attendedPresent bool
}

// AttentionNotifications is which of a daemon's notifications a desktop shows.
type AttentionNotifications struct {
	Enabled    bool     `json:"enabled" description:"False when the desktop shows none of this daemon's notifications: its notifications are off, or this machine is muted there."`
	MutedKinds []string `json:"mutedKinds,omitempty" maxItems:"32" itemMinLength:"1" itemMaxLength:"64" description:"Notification kinds the desktop does not show, such as pr_merged or other. Unknown kinds are ignored. At most 32, each at most 64 characters."`

	enabledPresent bool
}

// UnmarshalJSON tells an omitted or null attended from an explicit false, which
// ends the lease, while keeping the generated API schema non-nullable.
func (r *ReportAttentionRequest) UnmarshalJSON(data []byte) error {
	var wire struct {
		Attended      *bool                   `json:"attended"`
		TTLSeconds    int                     `json:"ttlSeconds"`
		Notifications *AttentionNotifications `json:"notifications"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	r.Attended = wire.Attended != nil && *wire.Attended
	r.attendedPresent = wire.Attended != nil
	r.TTLSeconds = wire.TTLSeconds
	r.Notifications = wire.Notifications
	return nil
}

// UnmarshalJSON tells an omitted or null enabled from an explicit false, which
// releases every phone push.
func (n *AttentionNotifications) UnmarshalJSON(data []byte) error {
	var wire struct {
		Enabled    *bool    `json:"enabled"`
		MutedKinds []string `json:"mutedKinds"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	n.Enabled = wire.Enabled != nil && *wire.Enabled
	n.enabledPresent = wire.Enabled != nil
	n.MutedKinds = wire.MutedKinds
	return nil
}

// TaskStatusQuery selects the task's turn.
type TaskStatusQuery struct {
	Turn string `query:"turn,omitempty" description:"A turn id, first (a worker's task), or latest (default): the newest turn that is not a worker report delivery."`
}

// TaskStatusResponse is one reading of a task by the `ao task wait --until done` rule.
type TaskStatusResponse struct {
	Status     string   `json:"status" enum:"starting,queued,running,needs_input,failed,done"`
	TaskID     string   `json:"taskId" description:"session:turn; pass it to ao task wait."`
	SessionIDs []string `json:"sessionIds" description:"The session and the workers the task started."`
	Reason     string   `json:"reason"`
	Fix        string   `json:"fix"`
	Reply      string   `json:"reply,omitempty" description:"The orchestrator's final reply, when done."`
	URL        string   `json:"url,omitempty"`
	Phase      string   `json:"phase,omitempty"`
	TurnID     string   `json:"turnId,omitempty"`
	Harness    string   `json:"harness,omitempty"`
}

// Package specgen builds the code-first OpenAPI document from the Go contract
// types. It lives outside apispec because it imports the controllers (to
// reflect their request/response shapes), and controllers import apispec (for
// the 501 stub) — keeping Build here breaks that cycle. apispec only embeds and
// serves the committed openapi.yaml; specgen produces it.
package specgen

import (
	"fmt"
	"net/http"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionimport"

	jsonschema "github.com/swaggest/jsonschema-go"
	openapi "github.com/swaggest/openapi-go"
	"github.com/swaggest/openapi-go/openapi31"

	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentmcp"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/githubpat"
	importsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/importer"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/systeminstall"
)

// Build reflects the Go contract types and the operation registry below into
// the OpenAPI document. It is the single source of truth for the /api/v1
// contract: `cmd/genspec` writes its output to apispec/openapi.yaml (the
// committed, embedded artifact) and TestBuild_MatchesEmbedded asserts the embed
// equals fresh Build() output so the two can never drift. Schema facets live as
// struct tags on the service.*/controllers.* types; operation metadata (path,
// status codes, summaries) lives here.
//
// Every wire shape is reflected straight from where it is used at runtime — the
// request bodies, path params, and response envelopes from controllers, the
// error envelope from httpd/envelope — so the served responses and the
// generated schema share one definition each.
func Build() ([]byte, error) {
	r := openapi31.NewReflector()
	// Derive `required` from the idiomatic Go convention: a JSON field without
	// `omitempty` is required. swaggest does not infer this on its own, so the
	// structs stay clean (only description/enum tags) and this hook adds the
	// required array. nonNullableSlices drops the spurious "null" type swaggest
	// stamps on every Go slice.
	r.DefaultOptions = append(r.DefaultOptions,
		func(rc *jsonschema.ReflectContext) { rc.EnvelopNullability = true },
		jsonschema.InterceptProp(requiredFromJSONTag),
		jsonschema.InterceptProp(itemLengthFromTags),
		jsonschema.InterceptNullability(nonNullableSlices),
		jsonschema.InterceptNullability(validNullableReferenceUnions),
		// Clean component schema names (which become the generated TS type names):
		// swaggest defaults to PackageType, e.g. "ProjectProject", "EnvelopeAPIError".
		jsonschema.InterceptDefName(schemaName),
	)

	r.Spec.SetTitle("Agent Orchestrator HTTP daemon")
	r.Spec.SetVersion("0.1.0-route-shell")
	r.Spec.SetDescription("Loopback-only HTTP surface served by the Go daemon. " +
		"Generated from Go (code-first) — do not edit by hand; run `go generate ./...`.")
	r.Spec.Servers = []openapi31.Server{
		*(&openapi31.Server{URL: "http://127.0.0.1:3001"}).WithDescription("Local daemon (loopback only)"),
	}
	r.Spec.Tags = []openapi31.Tag{
		*(&openapi31.Tag{Name: "agents"}).WithDescription(
			"Supported and locally runnable agent adapters"),
		*(&openapi31.Tag{Name: "projects"}).WithDescription(
			"Project registry, configuration, and lifecycle administration"),
		*(&openapi31.Tag{Name: "sessions"}).WithDescription(
			"Agent session lifecycle and messaging"),
		*(&openapi31.Tag{Name: "automations"}).WithDescription(
			"Recurring daemon-owned session schedules and durable run history"),
		*(&openapi31.Tag{Name: "prs"}).WithDescription(
			"Pull-request actions (SCM lane)"),
		*(&openapi31.Tag{Name: "reviews"}).WithDescription(
			"Code-review runs and findings"),
		*(&openapi31.Tag{Name: "notifications"}).WithDescription(
			"Durable dashboard notifications"),
		*(&openapi31.Tag{Name: "reports"}).WithDescription(
			"Durable worker reports"),
		*(&openapi31.Tag{Name: "goals"}).WithDescription(
			"Goals the orchestrator plans into steps, each served by a worker"),
		*(&openapi31.Tag{Name: "usage"}).WithDescription(
			"Token usage telemetry for AO sessions"),
		*(&openapi31.Tag{Name: "push"}).WithDescription(
			"Mobile push-device registration for OS push notifications"),
		*(&openapi31.Tag{Name: "webhook"}).WithDescription(
			"The webhook that receives every new notification, such as a bot routine's"),
		*(&openapi31.Tag{Name: "events"}).WithDescription(
			"Server-sent CDC event stream with durable replay"),
		*(&openapi31.Tag{Name: "import"}).WithDescription(
			"Legacy AO project import (availability probe and run)"),
		*(&openapi31.Tag{Name: "dev"}).WithDescription(
			"Developer-only maintenance operations"),
		*(&openapi31.Tag{Name: "mobile"}).WithDescription(
			"Connect Mobile LAN bridge control (loopback/desktop only)"),
		*(&openapi31.Tag{Name: "browser"}).WithDescription(
			"Target-isolated desktop browser runtime (loopback only)"),
		*(&openapi31.Tag{Name: "fs"}).WithDescription(
			"Read-only filesystem browsing for remote clients"),
		*(&openapi31.Tag{Name: "system"}).WithDescription(
			"Local machine readiness checks the desktop app runs before showing the board"),
		*(&openapi31.Tag{Name: "computer-use"}).WithDescription(
			"Cua Driver computer-use integration behind Settings and the agents' computer-use tools (loopback only, except /remote-computer-use, which the user's other computers call)"),
		*(&openapi31.Tag{Name: "link-preview"}).WithDescription(
			"Server-side unfurl of external links for the CSP-locked renderer"),
		*(&openapi31.Tag{Name: "github"}).WithDescription(
			"Local GitHub personal access token storage and repository listing"),
	}

	for _, op := range operations() {
		oc, err := r.NewOperationContext(op.method, op.path)
		if err != nil {
			return nil, fmt.Errorf("new operation %s %s: %w", op.method, op.path, err)
		}
		oc.SetID(op.id)
		oc.SetSummary(op.summary)
		oc.SetTags(op.tag)
		for _, param := range op.pathParams {
			oc.AddReqStructure(param)
		}
		if op.reqBody != nil {
			// AddReqStructure leaves requestBody.required absent, which
			// OpenAPI reads as optional. Most of these bodies are mandatory, so
			// force it — otherwise validators/generators treat the body as
			// skippable. Ops that genuinely accept an empty body opt out.
			if op.optionalReqBody {
				oc.AddReqStructure(op.reqBody)
			} else {
				oc.AddReqStructure(op.reqBody, openapi.WithCustomize(markRequestBodyRequired))
			}
		}
		for _, resp := range op.resps {
			opts := []openapi.ContentOption{openapi.WithHTTPStatus(resp.status)}
			if op.contentTypes != nil && op.contentTypes[resp.status] != "" {
				opts = append(opts, openapi.WithContentType(op.contentTypes[resp.status]))
			}
			oc.AddRespStructure(resp.body, opts...)
		}
		if err := r.AddOperation(oc); err != nil {
			return nil, fmt.Errorf("add operation %s %s: %w", op.method, op.path, err)
		}
		if op.method == http.MethodPost {
			switch op.path {
			case "/api/v1/sessions", "/api/v1/cloud-spawns", "/api/v1/sessions/{sessionId}/send", "/api/v1/sessions/{sessionId}/conversation/steer-or-send":
				body := r.Spec.Paths.MapOfPathItemValues[op.path].Post.RequestBody.RequestBody
				body.Content["multipart/form-data"] = openapi31.MediaType{}
				body.WithDescription("With X-AO-Attachment-Upload: 1, send a request part containing {request, files: [{name, size, sha256}]} followed by one file part per entry, in order.")
			}
		}
		if op.rawReqBody != "" {
			if err := setRawRequestBody(r.Spec, op.method, op.path, op.rawReqBody); err != nil {
				return nil, err
			}
		}
	}

	return r.Spec.MarshalYAML()
}

// schemaName maps swaggest's default PackageType component names (e.g.
// "ProjectProject", "EnvelopeAPIError") to the clean, stable schema names that
// become the generated TypeScript type names. Every reflected type is listed
// explicitly: an unrecognised default name is returned verbatim, so a new type
// surfaces as a visibly-wrong "PackageType" name in the diff (and the drift
// test) rather than silently colliding with an existing schema via a
// TrimPrefix catch-all.
func schemaName(_ reflect.Type, defaultName string) string {
	if clean, ok := schemaNames[defaultName]; ok {
		return clean
	}
	return defaultName
}

// schemaNames is the exhaustive default→clean mapping for every type reflected
// by projectOperations(). Add an entry when a new contract type is introduced;
// the drift test fails until the spec is regenerated, which flags the gap.
var schemaNames = map[string]string{ //nolint:gosec // Public OpenAPI type names include reset-credit contracts; no credential value is stored here.
	"DomainAutoSpawnPause":                                 "AutoSpawnPause",
	"DomainChatExcerptSnapshot":                            "ChatExcerptSnapshot",
	"DomainChatExcerptRange":                               "ChatExcerptRange",
	"DomainChatExcerptTurnSnapshot":                        "ChatExcerptTurnSnapshot",
	"DomainChatExcerptTurnMessage":                         "ChatExcerptTurnMessage",
	"ControllersConversationFindResponse":                  "ConversationFindResponse",
	"ChatFindOccurrence":                                   "ConversationFindOccurrence",
	"DictationStatus":                                      "DictationStatus",
	"DictationModel":                                       "DictationModel",
	"ControllersDictationRequest":                          "DictationRequest",
	"ControllersBackgroundTaskResponse":                    "BackgroundTaskResponse",
	"ControllersTaskStatusResponse":                        "TaskStatusResponse",
	"ControllersBackgroundTasksResponse":                   "BackgroundTasksResponse",
	"ControllersBackgroundTaskOutputResponse":              "BackgroundTaskOutputResponse",
	"ControllersListBackgroundTasksResponse":               "ListBackgroundTasksResponse",
	"ControllersTelemetryIdentityResponse":                 "TelemetryIdentityResponse",
	"ControllersAgentAccountIDParam":                       "AgentAccountIDParam",
	"ControllersAgentLoginActionRequest":                   "AgentLoginActionRequest",
	"ControllersAgentAccountLoginIDParam":                  "AgentAccountLoginIDParam",
	"ControllersAgentAccountSessionIDParam":                "AgentAccountSessionIDParam",
	"ControllersAgentAccountListQuery":                     "AgentAccountListQuery",
	"ControllersAgentAccountUsageQuery":                    "AgentAccountUsageQuery",
	"ControllersAgentAccountResponse":                      "AgentAccountResponse",
	"ControllersAgentAccountsResponse":                     "AgentAccountsResponse",
	"ControllersUpdateAgentAccountRequest":                 "UpdateAgentAccountRequest",
	"ControllersStartAgentAccountLoginRequest":             "StartAgentAccountLoginRequest",
	"ControllersStartAgentAccountLoginResponse":            "StartAgentAccountLoginResponse",
	"ControllersVerifyAgentAccountLoginResponse":           "VerifyAgentAccountLoginResponse",
	"ControllersConsumeAgentAccountResetCreditRequest":     "ConsumeAgentAccountResetCreditRequest",
	"ControllersConsumeAgentAccountResetCreditResponse":    "ConsumeAgentAccountResetCreditResponse",
	"ControllersAgentAccountUsageResponse":                 "AgentAccountUsageResponse",
	"ControllersAgentAccountUsageRow":                      "AgentAccountUsageRow",
	"ControllersAgentAccountUsageDay":                      "AgentAccountUsageDay",
	"ControllersAgentAccountUsageByModel":                  "AgentAccountUsageByModel",
	"ControllersSessionAgentAccountsResponse":              "SessionAgentAccountsResponse",
	"ControllersResumeUsageLimitRequest":                   "ResumeUsageLimitRequest",
	"ControllersSwitchSessionAgentAccountRequest":          "SwitchSessionAgentAccountRequest",
	"ControllersSetNextAgentAccountRequest":                "SetNextAgentAccountRequest",
	"DomainAgentAccountLimits":                             "AgentAccountLimits",
	"DomainAgentAccountLimitWindow":                        "AgentAccountLimitWindow",
	"DomainAgentAccountExtraUsage":                         "AgentAccountExtraUsage",
	"DomainAgentAccountActivity":                           "AgentAccountActivity",
	"DomainAwakeState":                                     "AwakeState",
	"DomainAwakeSettings":                                  "AwakeSettings",
	"DomainAwakeSession":                                   "AwakeSession",
	"DomainAwakeCapability":                                "AwakeCapability",
	"DomainAwakeObservation":                               "AwakeObservation",
	"DomainStartAwakeRequest":                              "StartAwakeRequest",
	"ControllersResolveFileReferenceResponse":              "ResolveFileReferenceResponse",
	"ControllersConversationFileReferenceRequest":          "ConversationFileReferenceRequest",
	"PortsChatFileReferenceSource":                         "ChatFileReferenceSource",
	"PortsChatFileReferenceLine":                           "ChatFileReferenceLine",
	"DomainHarnessDefault":                                 "HarnessDefault",
	"ControllersUpdateHarnessDefaultRequest":               "UpdateHarnessDefaultRequest",
	"ControllersUpdateStandaloneDefaultRequest":            "UpdateStandaloneDefaultRequest",
	"DomainStandaloneDefault":                              "StandaloneDefault",
	"ControllersSettingsResponse":                          "SettingsResponse",
	"ControllersDesktopWorkspaceLocationResponse":          "DesktopWorkspaceLocationResponse",
	"ControllersDesktopArtifactLocationResponse":           "DesktopArtifactLocationResponse",
	"ControllersCloudSuggestionSignals":                    "CloudSuggestionSignals",
	"ControllersCloudSuggestionConfig":                     "CloudSuggestionConfig",
	"ControllersCloudSuggestionSessionState":               "CloudSuggestionSessionState",
	"ControllersCloudSuggestionStateRequest":               "CloudSuggestionStateRequest",
	"ControllersCloudSuggestionRequest":                    "CloudSuggestionRequest",
	"ControllersCloudSuggestionRequestView":                "CloudSuggestionRequestView",
	"ControllersCloudSuggestionSubmitResponse":             "CloudSuggestionSubmitResponse",
	"ControllersCloudAdviceResponse":                       "CloudAdviceResponse",
	"ControllersCloudSuggestionRequestsResponse":           "CloudSuggestionRequestsResponse",
	"ControllersCloudSuggestionOutcomeRequest":             "CloudSuggestionOutcomeRequest",
	"ControllersUpdateSessionInterfaceRequest":             "UpdateSessionInterfaceRequest",
	"ControllersUpdateChatHibernationRequest":              "UpdateChatHibernationRequest",
	"ControllersUpdateVersionRefreshRequest":               "UpdateVersionRefreshRequest",
	"ControllersUpdateComputerUseRequest":                  "UpdateComputerUseRequest",
	"ControllersUpdateCommitAttributionRequest":            "UpdateCommitAttributionRequest",
	"ControllersUpdateMoreArtifactsRequest":                "UpdateMoreArtifactsRequest",
	"ControllersUpdateSkillSharingRequest":                 "UpdateSkillSharingRequest",
	"ControllersUpdateBrowserScriptsRequest":               "UpdateBrowserScriptsRequest",
	"ControllersLocalSkillResponse":                        "LocalSkillResponse",
	"ControllersLocalSkillsResponse":                       "LocalSkillsResponse",
	"ControllersPackSkillRequest":                          "PackSkillRequest",
	"ControllersReceivedSkillResponse":                     "ReceivedSkillResponse",
	"ControllersReceivedSkillsResponse":                    "ReceivedSkillsResponse",
	"ControllersUnreadableLocalSkill":                      "UnreadableLocalSkill",
	"ControllersUpdateBackgroundCIRequest":                 "UpdateBackgroundCIRequest",
	"ControllersUpdateNotificationsRevampRequest":          "UpdateNotificationsRevampRequest",
	"ControllersUpdateOrchestratorNotificationsRequest":    "UpdateOrchestratorNotificationsRequest",
	"ControllersOrchestratorNotificationSettings":          "OrchestratorNotificationSettings",
	"ControllersUpdateOrchestratorModeRequest":             "UpdateOrchestratorModeRequest",
	"ControllersUpdateSessionRetentionRequest":             "UpdateSessionRetentionRequest",
	"ControllersUpdateAccountHandoffRequest":               "UpdateAccountHandoffRequest",
	"ControllersUpdateLocalOnlyRequest":                    "UpdateLocalOnlyRequest",
	"ControllersUpdateArchiveOnMergeRequest":               "UpdateArchiveOnMergeRequest",
	"ControllersConversationSnapshotResponse":              "ConversationSnapshotResponse",
	"ControllersConversationOutputResponse":                "ConversationOutputResponse",
	"ControllersConversationTurnResponse":                  "ConversationTurnResponse",
	"ControllersConversationUsageLimitResponse":            "ConversationUsageLimitResponse",
	"ControllersSetTurnAutoResumeRequest":                  "SetTurnAutoResumeRequest",
	"ControllersConversationTurnDiffResponse":              "ConversationTurnDiffResponse",
	"ControllersConversationDiffFileResponse":              "ConversationDiffFileResponse",
	"ControllersConversationMessageResponse":               "ConversationMessageResponse",
	"ControllersConversationActivityResponse":              "ConversationActivityResponse",
	"ControllersSendConversationMessageRequest":            "SendConversationMessageRequest",
	"ControllersConversationBotMentionRequest":             "ConversationBotMentionRequest",
	"ControllersListCloudBotMentionsResponse":              "ListCloudBotMentionsResponse",
	"ControllersCloudBotMentionView":                       "CloudBotMentionView",
	"ControllersRecordCloudBotMentionRequest":              "RecordCloudBotMentionRequest",
	"ControllersSetChatViewRequest":                        "SetChatViewRequest",
	"ControllersConversationPromptSuggestionRequest":       "ConversationPromptSuggestionRequest",
	"ControllersConversationPromptSuggestionResponse":      "ConversationPromptSuggestionResponse",
	"ControllersConversationImageContentRequest":           "ConversationImageContentRequest",
	"ControllersConversationResourceContentRequest":        "ConversationResourceContentRequest",
	"ControllersConversationExcerptReferenceRequest":       "ConversationExcerptReferenceRequest",
	"ControllersSendConversationMessageResponse":           "SendConversationMessageResponse",
	"ControllersEditConversationMessageRequest":            "EditConversationMessageRequest",
	"ControllersEditQueuedConversationMessageRequest":      "EditQueuedConversationMessageRequest",
	"ControllersReorderQueuedConversationTurnsRequest":     "ReorderQueuedConversationTurnsRequest",
	"ControllersConversationContentSummaryResponse":        "ConversationContentSummaryResponse",
	"ControllersEditConversationMessageResponse":           "EditConversationMessageResponse",
	"ControllersActivateConversationBranchResponse":        "ActivateConversationBranchResponse",
	"ControllersCreateConversationSideChatRequest":         "CreateConversationSideChatRequest",
	"ControllersCreateConversationSideChatResponse":        "CreateConversationSideChatResponse",
	"ControllersSideChatListResponse":                      "SideChatListResponse",
	"ControllersSideChatSnapshotResponse":                  "SideChatSnapshotResponse",
	"ControllersSendSideQuestionRequest":                   "SendSideQuestionRequest",
	"ControllersSideQuestionResponse":                      "SideQuestionResponse",
	"ControllersSideLabelRequest":                          "SideLabelRequest",
	"ControllersSideSettingsRequest":                       "SideSettingsRequest",
	"ControllersSideDraftRequest":                          "SideDraftRequest",
	"ControllersSideDraftResponse":                         "SideDraftResponse",
	"ControllersSideChatLaunchClaimRequest":                "SideChatLaunchClaimRequest",
	"ControllersSideChatLaunchState":                       "SideChatLaunchState",
	"ChatSideRecoveryRecord":                               "SideRecoveryRecord",
	"ChatSideRecoveryTurn":                                 "SideRecoveryTurn",
	"DomainSideConversation":                               "SideConversation",
	"DomainSideTurn":                                       "SideTurn",
	"DomainConversationTurnArtifact":                       "SideTurnArtifact",
	"DomainSideContent":                                    "SideContent",
	"DomainSideMessage":                                    "SideMessage",
	"DomainSideActivity":                                   "SideActivity",
	"DomainSideDecision":                                   "SideDecision",
	"DomainSideInput":                                      "SideInput",
	"DomainSideSnapshot":                                   "SideSnapshot",
	"ControllersConversationBranchPointResponse":           "ConversationBranchPointResponse",
	"ControllersConversationBranchMaterializationResponse": "ConversationBranchMaterializationResponse",
	"ControllersResolveConversationApprovalRequest":        "ResolveConversationApprovalRequest",
	"ControllersResolveConversationInputRequest":           "ResolveConversationInputRequest",
	"ControllersSuggestObjectiveRequest":                   "SuggestObjectiveRequest",
	"ControllersSuggestConversationRepliesRequest":         "SuggestConversationRepliesRequest",
	"ControllersConversationQuickRepliesResponse":          "ConversationQuickRepliesResponse",
	"ControllersConversationQuickReply":                    "ConversationQuickReply",
	"ControllersAskConversationQuestionsRequest":           "AskConversationQuestionsRequest",
	"ControllersAskConversationQuestion":                   "AskConversationQuestion",
	"ControllersAskConversationQuestionOption":             "AskConversationQuestionOption",
	"ControllersAskConversationQuestionsResponse":          "AskConversationQuestionsResponse",
	"ControllersAskConversationQuestionAnswer":             "AskConversationQuestionAnswer",
	"ControllersConversationModelsResponse":                "ConversationModelsResponse",
	"ControllersConversationModelResponse":                 "ConversationModelResponse",
	"ControllersConversationConfigOptionsResponse":         "ConversationConfigOptionsResponse",
	"ControllersConversationConfigOptionResponse":          "ConversationConfigOptionResponse",
	"ControllersConversationConfigChoiceResponse":          "ConversationConfigChoiceResponse",
	"ControllersSetConversationConfigOptionRequest":        "SetConversationConfigOptionRequest",
	"ControllersConversationSkillsResponse":                "ConversationSkillsResponse",
	"ControllersConversationSkillResponse":                 "ConversationSkillResponse",
	"ControllersConversationTurnSettingsPayload":           "ConversationTurnSettingsPayload",
	"ControllersConversationUsagePayload":                  "ConversationUsagePayload",
	"ControllersConversationRateLimitsPayload":             "ConversationRateLimitsPayload",
	"ControllersConversationPlanResponse":                  "ConversationPlanResponse",
	"ControllersConversationPlanStepResponse":              "ConversationPlanStepResponse",
	"ControllersConversationModelReroutePayload":           "ConversationModelReroutePayload",
	"ControllersConversationAccountPayload":                "ConversationAccountPayload",
	"ControllersConversationThreadStatePayload":            "ConversationThreadStatePayload",
	"ControllersConversationMCPServerPayload":              "ConversationMCPServerPayload",
	"ControllersReloadConversationMCPServersResponse":      "ReloadConversationMCPServersResponse",
	"ControllersSetConversationMCPServerEnabledRequest":    "SetConversationMCPServerEnabledRequest",
	"ControllersConversationMCPSignInRequest":              "ConversationMCPSignInRequest",
	"ControllersConversationMCPSignInResponse":             "ConversationMCPSignInResponse",
	"ControllersFinishConversationMCPSignInRequest":        "FinishConversationMCPSignInRequest",
	"ControllersCompactConversationResponse":               "CompactConversationResponse",
	"ControllersPrewarmChatAgentResponse":                  "PrewarmChatAgentResponse",
	"ControllersUnavailableChatAgentsResponse":             "UnavailableChatAgentsResponse",
	"ControllersUnavailableChatAgent":                      "UnavailableChatAgent",
	"ControllersChatPermissionModesResponse":               "ChatPermissionModesResponse",
	"ControllersChatAgentPermissionModes":                  "ChatAgentPermissionModes",
	"ControllersProviderSwitchResponse":                    "ProviderSwitchResponse",
	"ControllersProviderSwitchRequest":                     "ProviderSwitchRequest",
	"DomainProviderSwitchState":                            "ProviderSwitchState",
	"ControllersSessionHistoryQuery":                       "SessionHistoryQuery",
	"ControllersSubagentResultQuery":                       "SubagentResultQuery",
	"ControllersSubagentResultResponse":                    "SubagentResultResponse",
	"DomainHandoffTurn":                                    "SessionHistoryTurn",
	"ControllersSessionHistoryResponse":                    "SessionHistoryResponse",
	"ControllersRollbackConversationRequest":               "RollbackConversationRequest",
	"ControllersRollbackConversationResponse":              "RollbackConversationResponse",
	"ControllersRollbackPreviewResponse":                   "RollbackPreviewResponse",
	"ControllersRollbackFileChange":                        "RollbackFileChange",
	"ControllersRetryTurnResponse":                         "RetryTurnResponse",
	"ControllersSetConversationTitleRequest":               "SetConversationTitleRequest",
	"ControllersSetConversationTitleResponse":              "SetConversationTitleResponse",
	"ControllersSteerConversationRequest":                  "SteerConversationRequest",
	"ControllersPublishRenderRequest":                      "PublishRenderRequest",
	"ControllersPublishMediaRequest":                       "PublishMediaRequest",
	"ControllersCanvasFrame":                               "CanvasFrame",
	"ControllersCanvasResponse":                            "CanvasResponse",
	"ControllersCanvasFrameInput":                          "CanvasFrameInput",
	"ControllersPutCanvasFramesRequest":                    "PutCanvasFramesRequest",
	"ControllersPutCanvasFramesResponse":                   "PutCanvasFramesResponse",
	"ControllersDeleteCanvasFramesRequest":                 "DeleteCanvasFramesRequest",
	"ControllersCanvasFrameSourceResponse":                 "CanvasFrameSourceResponse",
	"ControllersExportCanvasFramesRequest":                 "ExportCanvasFramesRequest",
	"ControllersExportedCanvasFrame":                       "ExportedCanvasFrame",
	"ControllersExportCanvasFramesResponse":                "ExportCanvasFramesResponse",
	"ControllersCanvasElementRef":                          "CanvasElementRef",
	"ControllersCanvasComment":                             "CanvasComment",
	"ControllersAddCanvasCommentRequest":                   "AddCanvasCommentRequest",
	"ControllersAddCanvasCommentResponse":                  "AddCanvasCommentResponse",
	"ControllersResolveCanvasCommentsRequest":              "ResolveCanvasCommentsRequest",
	"ControllersPublishRenderResponse":                     "PublishRenderResponse",
	"ControllersPublishMediaResponse":                      "PublishMediaResponse",
	"ControllersRenderCheckRequest":                        "RenderCheckRequest",
	"ControllersRenderCheckResponse":                       "RenderCheckResponse",
	"ControllersRenderCheckScreenshot":                     "RenderCheckScreenshot",
	"ControllersRenderConsoleMessage":                      "RenderConsoleMessage",
	"ControllersSaveRenderArtifactRequest":                 "SaveRenderArtifactRequest",
	"ControllersSaveRenderArtifactResponse":                "SaveRenderArtifactResponse",
	"ControllersSaveMediaArtifactRequest":                  "SaveMediaArtifactRequest",
	"ControllersSaveMediaArtifactResponse":                 "SaveMediaArtifactResponse",
	"ControllersSteerConversationResponse":                 "SteerConversationResponse",
	"ControllersSteerOrSendConversationResponse":           "SteerOrSendConversationResponse",
	"ControllersPromoteQueuedTurnResponse":                 "PromoteQueuedTurnResponse",
	"ControllersAutomationIDParam":                         "AutomationIDParam",
	"ControllersListAutomationsQuery":                      "ListAutomationsQuery",
	"ControllersListAutomationRunsQuery":                   "ListAutomationRunsQuery",
	"ControllersCreateAutomationRequest":                   "CreateAutomationRequest",
	"ControllersUpdateAutomationRequest":                   "UpdateAutomationRequest",
	"ControllersAutomationRunSummaryResponse":              "AutomationRunSummaryResponse",
	"ControllersAutomationResponse":                        "AutomationResponse",
	"ControllersAutomationEnvelope":                        "AutomationEnvelope",
	"ControllersListAutomationsResponse":                   "ListAutomationsResponse",
	"ControllersAutomationRunResponse":                     "AutomationRunResponse",
	"ControllersListAutomationRunsResponse":                "ListAutomationRunsResponse",
	"ControllersAutomationRunEnvelope":                     "AutomationRunEnvelope",
	"ControllersGoalIDParam":                               "GoalIDParam",
	"ControllersGoalStepParam":                             "GoalStepParam",
	"ControllersListGoalsQuery":                            "ListGoalsQuery",
	"ControllersGoalStepInput":                             "GoalStepInput",
	"ControllersCreateGoalRequest":                         "CreateGoalRequest",
	"ControllersUpdateGoalRequest":                         "UpdateGoalRequest",
	"ControllersSetGoalPlanRequest":                        "SetGoalPlanRequest",
	"ControllersUpdateGoalStepRequest":                     "UpdateGoalStepRequest",
	"ControllersGoalWorkerPRResponse":                      "GoalWorkerPRResponse",
	"ControllersGoalWorkerReportResponse":                  "GoalWorkerReportResponse",
	"ControllersGoalWorkerResponse":                        "GoalWorkerResponse",
	"ControllersGoalStepResponse":                          "GoalStepResponse",
	"ControllersGoalResponse":                              "GoalResponse",
	"ControllersGoalEnvelope":                              "GoalEnvelope",
	"ControllersListGoalsResponse":                         "ListGoalsResponse",
	// httpd/envelope
	"EnvelopeAPIError": "APIError",
	// observe/ownership
	"OwnershipOwner": "ReportingOwner",
	// domain
	"DomainProjectID":                 "ProjectID",
	"DomainSessionID":                 "SessionID",
	"DomainIssueID":                   "IssueID",
	"DomainSession":                   "Session",
	"DomainSessionProvisionStep":      "SessionProvisionStep",
	"DomainSessionBranchState":        "SessionBranchState",
	"DomainSessionStaleBinary":        "SessionStaleBinary",
	"DomainSessionWait":               "SessionWait",
	"DomainProjectConfig":             "ProjectConfig",
	"DomainTrackerIntakeConfig":       "TrackerIntakeConfig",
	"ControllersTriggerReviewRequest": "TriggerReviewRequest",
	"DomainContainerReapConfig":       "ContainerReapConfig",
	"DomainAttributionConfig":         "AttributionConfig",
	"DomainAgentConfig":               "AgentConfig",
	"DomainRoleOverride":              "RoleOverride",
	// httpd/controllers (wire envelopes)
	"ControllersListProjectsResponse":                     "ListProjectsResponse",
	"ControllersProjectResponse":                          "ProjectResponse",
	"ControllersClonePrepareStreamEvent":                  "ClonePrepareStreamEvent",
	"ControllersAgentIDParam":                             "AgentIDParam",
	"ControllersCodexAccountIDParam":                      "CodexAccountIDParam",
	"ControllersCodexAccountLoginIDParam":                 "CodexAccountLoginIDParam",
	"ControllersGetProjectResponse":                       "ProjectGetResponse",
	"ControllersProjectOrDegraded":                        "ProjectOrDegraded",
	"ControllersListSessionsQuery":                        "ListSessionsQuery",
	"ControllersListDirsQuery":                            "ListDirsQuery",
	"ControllersListDirsResponse":                         "ListDirsResponse",
	"ControllersFSEntry":                                  "FSEntry",
	"ControllersCleanupSessionsQuery":                     "CleanupSessionsQuery",
	"ControllersListSessionsResponse":                     "ListSessionsResponse",
	"ControllersSessionArchiveSummary":                    "SessionArchiveSummary",
	"ControllersSpawnSessionRequest":                      "SpawnSessionRequest",
	"ControllersCheckCloudAccessRequest":                  "CheckCloudAccessRequest",
	"ControllersCloudAccessRequestsResponse":              "CloudAccessRequestsResponse",
	"ControllersAnswerCloudAccessRequest":                 "AnswerCloudAccessRequest",
	"DomainCloudAccessRequest":                            "CloudAccessRequest",
	"ControllersCloudSpawnRequest":                        "CloudSpawnRequest",
	"ControllersCloudSpawnOrigin":                         "CloudSpawnOrigin",
	"ControllersSpawnSessionResponse":                     "SpawnSessionResponse",
	"ControllersSessionResponse":                          "SessionResponse",
	"ControllersSessionArtifactView":                      "SessionArtifact",
	"ControllersSessionPreviewResponse":                   "SessionPreviewResponse",
	"ControllersSetSessionPreviewRequest":                 "SetSessionPreviewRequest",
	"ControllersMarkSessionReadRequest":                   "MarkSessionReadRequest",
	"ControllersStartPreviewServerRequest":                "StartPreviewServerRequest",
	"ControllersPreviewServerStatusResponse":              "PreviewServerStatusResponse",
	"ControllersBrowserStatusQuery":                       "BrowserStatusQuery",
	"ControllersBrowserRemoteCommandRequest":              "BrowserRemoteCommandRequest",
	"ControllersBrowserRemoteCommandResponse":             "BrowserRemoteCommandResponse",
	"ControllersBrowserStatusResponse":                    "BrowserStatusResponse",
	"ControllersDevicePlatformStatus":                     "DevicePlatformStatus",
	"ControllersDeviceSummary":                            "DeviceSummary",
	"ControllersDeviceAgentControl":                       "DeviceAgentControl",
	"ControllersDeviceLease":                              "DeviceLease",
	"ControllersDeviceBuild":                              "DeviceBuild",
	"ControllersDeviceDevServer":                          "DeviceDevServer",
	"ControllersDeviceStatusResponse":                     "DeviceStatusResponse",
	"ControllersStorageItem":                              "StorageItem",
	"ControllersStorageResponse":                          "StorageResponse",
	"ControllersStorageDeleteRequest":                     "StorageDeleteRequest",
	"ControllersWirelessPairingView":                      "WirelessPairing",
	"ControllersWirelessPairingResponse":                  "WirelessPairingResponse",
	"ControllersSessionDeviceResponse":                    "SessionDeviceResponse",
	"ControllersOpenSessionDeviceRequest":                 "OpenSessionDeviceRequest",
	"ControllersInstallSessionDeviceRequest":              "InstallSessionDeviceRequest",
	"ControllersLaunchSessionDeviceRequest":               "LaunchSessionDeviceRequest",
	"ControllersCloseSessionDeviceRequest":                "CloseSessionDeviceRequest",
	"ControllersPressSessionDeviceButtonRequest":          "PressSessionDeviceButtonRequest",
	"ControllersSetSessionDeviceQualityRequest":           "SetSessionDeviceQualityRequest",
	"ControllersBrowserCommandRequest":                    "BrowserCommandRequest",
	"ControllersBrowserCommandResponse":                   "BrowserCommandResponse",
	"ControllersSetSessionMergePolicyRequest":             "SetSessionMergePolicyRequest",
	"ControllersSetSessionMergePolicyResponse":            "SetSessionMergePolicyResponse",
	"ControllersSetSessionAutoInjectReviewRequest":        "SetSessionAutoInjectReviewRequest",
	"ControllersSetSessionAutoInjectReviewResponse":       "SetSessionAutoInjectReviewResponse",
	"ControllersSetSessionAutoInjectCIRequest":            "SetSessionAutoInjectCIRequest",
	"ControllersSetSessionAutoInjectCIResponse":           "SetSessionAutoInjectCIResponse",
	"ControllersRenameSessionRequest":                     "RenameSessionRequest",
	"ControllersSetSessionReviewerRequest":                "SetSessionReviewerRequest",
	"ControllersRenameSessionResponse":                    "RenameSessionResponse",
	"ControllersRestoreSessionResponse":                   "RestoreSessionResponse",
	"ControllersExitAgentResponse":                        "ExitAgentResponse",
	"ControllersPrepareTransferRequest":                   "PrepareTransferRequest",
	"ControllersSessionTransferResponse":                  "SessionTransferResponse",
	"ControllersReceiveTransferRequest":                   "ReceiveTransferRequest",
	"ControllersReceiveTransferResponse":                  "ReceiveTransferResponse",
	"ControllersCommitTransferRequest":                    "CommitTransferRequest",
	"ControllersCommitTransferResponse":                   "CommitTransferResponse",
	"ControllersCancelTransferRequest":                    "CancelTransferRequest",
	"ControllersCancelTransferResponse":                   "CancelTransferResponse",
	"ControllersStartHostMoveRequest":                     "StartHostMoveRequest",
	"ControllersHostMoveResponse":                         "HostMoveResponse",
	"ControllersStartProjectMoveRequest":                  "StartProjectMoveRequest",
	"ControllersProjectMoveResponse":                      "ProjectMoveResponse",
	"SessionProjectMoveStatus":                            "ProjectMoveStatus",
	"ControllersMoveRequestResponse":                      "MoveRequestResponse",
	"ControllersRequestMoveBody":                          "RequestMoveBody",
	"SessionMoveRequest":                                  "MoveRequest",
	"SessionHostMoveStatus":                               "HostMoveStatus",
	"HostcallHost":                                        "HostTarget",
	"ControllersSessionTransferStateResponse":             "SessionTransferStateResponse",
	"DomainSessionTransfer":                               "SessionTransfer",
	"DomainSessionTransferSource":                         "SessionTransferSource",
	"DomainArtifactTotals":                                "ArtifactTotals",
	"DomainSessionTransferNative":                         "SessionTransferNative",
	"DomainSessionTransferDestination":                    "SessionTransferDestination",
	"DomainSessionMovedTo":                                "SessionMovedTo",
	"ControllersMovePreviewResponse":                      "MovePreviewResponse",
	"ControllersMoveChange":                               "MoveChange",
	"ControllersMovePreviewRepo":                          "MovePreviewRepository",
	"ControllersMoveExportRequest":                        "MoveExportRequest",
	"ControllersMoveExportResponse":                       "MoveExportResponse",
	"ControllersMoveCloneRequest":                         "MoveCloneRequest",
	"ControllersMoveCloneResponse":                        "MoveCloneResponse",
	"ControllersMoveProgressResponse":                     "MoveProgressResponse",
	"ControllersMoveRepositoryProgress":                   "MoveRepositoryProgress",
	"ControllersMoveImportRequest":                        "MoveImportRequest",
	"ControllersMoveImportResponse":                       "MoveImportResponse",
	"ControllersMoveAbandonRequest":                       "MoveAbandonRequest",
	"ControllersMoveCancelRequest":                        "MoveCancelRequest",
	"ControllersMoveAbandonResponse":                      "MoveAbandonResponse",
	"ControllersMoveCompleteRequest":                      "MoveCompleteRequest",
	"ControllersMoveCompleteResponse":                     "MoveCompleteResponse",
	"SessionMoveManifest":                                 "MoveManifest",
	"SessionMoveRepository":                               "MoveRepository",
	"DomainSessionMove":                                   "SessionMove",
	"ControllersResumeAgentResponse":                      "ResumeAgentResponse",
	"ControllersSavedTerminalQuery":                       "SavedTerminalQuery",
	"ControllersSavedTerminalResponse":                    "SavedTerminalResponse",
	"ControllersStartSessionInterfaceTransitionRequest":   "StartSessionInterfaceTransitionRequest",
	"ControllersSessionInterfaceTransitionView":           "SessionInterfaceTransition",
	"ControllersSessionInterfaceTransitionStatusResponse": "SessionInterfaceTransitionStatusResponse",
	"ControllersStartSessionInterfaceTransitionResponse":  "StartSessionInterfaceTransitionResponse",
	"ControllersCancelSessionInterfaceTransitionResponse": "CancelSessionInterfaceTransitionResponse",
	"ControllersInterfaceTransitionNoticeAckResponse":     "AcknowledgeSessionInterfaceTransitionNoticeResponse",
	"ControllersCleanupSessionsResponse":                  "CleanupSessionsResponse",
	"ControllersCleanupSkippedSession":                    "CleanupSkippedSession",
	"ControllersWorkspaceFileQuery":                       "WorkspaceFileQuery",
	"ControllersArtifactFileQuery":                        "ArtifactFileQuery",
	"ControllersArtifactFileResponse":                     "ArtifactFileResponse",
	"ControllersUpdateArtifactFileRequest":                "UpdateArtifactFileRequest",
	"ControllersGitHubStatusResponse":                     "GitHubStatusResponse",
	"ControllersGitHubRepositoryResponse":                 "GitHubRepositoryResponse",
	"ControllersArtifactVersionQuery":                     "ArtifactVersionQuery",
	"ControllersArtifactVersionSummary":                   "ArtifactVersionSummary",
	"ControllersListArtifactVersionsResponse":             "ListArtifactVersionsResponse",
	"ControllersArtifactVersionResponse":                  "ArtifactVersionResponse",
	"ControllersRestoreArtifactVersionRequest":            "RestoreArtifactVersionRequest",
	"ControllersSyncArtifactVersionsRequest":              "SyncArtifactVersionsRequest",
	"ControllersRegisterArtifactsRequest":                 "RegisterArtifactsRequest",
	"ControllersArtifactSnapshotParam":                    "ArtifactSnapshotParam",
	"ControllersPrepareArtifactSnapshotRequest":           "PrepareArtifactSnapshotRequest",
	"ControllersArtifactSnapshotFile":                     "ArtifactSnapshotFile",
	"ControllersArtifactSnapshotSkip":                     "ArtifactSnapshotSkip",
	"ControllersArtifactSnapshotPart":                     "ArtifactSnapshotPart",
	"ControllersArtifactSnapshotUpload":                   "ArtifactSnapshotUpload",
	"ControllersArtifactSnapshot":                         "ArtifactSnapshot",
	"ControllersArtifactSnapshotResponse":                 "ArtifactSnapshotResponse",
	"ControllersArtifactSnapshotPartHashesRequest":        "ArtifactSnapshotPartHashesRequest",
	"ControllersArtifactSnapshotPartHash":                 "ArtifactSnapshotPartHash",
	"ControllersArtifactSnapshotPartHashesResponse":       "ArtifactSnapshotPartHashesResponse",
	"ControllersArtifactSnapshotPresignedPart":            "ArtifactSnapshotPresignedPart",
	"ControllersUploadArtifactSnapshotRequest":            "UploadArtifactSnapshotRequest",
	"ControllersShareLinkRecord":                          "ShareLinkRecord",
	"ControllersShareLinksResponse":                       "ShareLinksResponse",
	"ControllersSetShareLinkRequest":                      "SetShareLinkRequest",
	"ControllersShareLinkAccessRequest":                   "ShareLinkAccessRequest",
	"ControllersAdoptShareLinkRequest":                    "AdoptShareLinkRequest",
	"ControllersShareLinkState":                           "ShareLinkState",
	"ControllersSyncShareLinksRequest":                    "SyncShareLinksRequest",
	"ControllersRecordSnapshotShareRequest":               "RecordSnapshotShareRequest",
	"ControllersShareLinkIDParam":                         "ShareLinkIDParam",
	"ControllersRegisterArtifactsResponse":                "RegisterArtifactsResponse",
	"ControllersPRFileQuery":                              "PRFileQuery",
	"ControllersPRFileRevisionQuery":                      "PRFileRevisionQuery",
	"ControllersUpdateWorkspaceFileRequest":               "UpdateWorkspaceFileRequest",
	"ControllersUpdateMemoryFileRequest":                  "UpdateMemoryFileRequest",
	"ControllersWorkspaceFileBlobQuery":                   "WorkspaceFileBlobQuery",
	"ControllersWorkspaceFileRevisionQuery":               "WorkspaceFileRevisionQuery",
	"ControllersWorkspaceSearchQuery":                     "WorkspaceSearchQuery",
	"ControllersAttachmentUploadResponse":                 "AttachmentUploadResponse",
	"ControllersStageSessionAttachmentsRequest":           "StageSessionAttachmentsRequest",
	"ControllersStageSessionAttachmentsResponse":          "StageSessionAttachmentsResponse",
	"ControllersUpdateSessionAttachmentLeasesRequest":     "UpdateSessionAttachmentLeasesRequest",
	"ControllersUpdateSessionAttachmentLeasesResponse":    "UpdateSessionAttachmentLeasesResponse",
	"ControllersAttachmentInput":                          "AttachmentInput",
	"ControllersMessageSenderHost":                        "MessageSenderHost",
	"ControllersListWorkspaceFilesResponse":               "ListWorkspaceFilesResponse",
	"ControllersWorkspaceManifestResponse":                "WorkspaceManifestResponse",
	"ControllersWorkspaceHistoryResponse":                 "WorkspaceHistoryResponse",
	"ControllersWorkspaceHistoryQuery":                    "WorkspaceHistoryQuery",
	"ControllersWorkspaceViewResponse":                    "WorkspaceViewResponse",
	"ControllersWorkspaceCommitSelectionRequest":          "WorkspaceCommitSelectionRequest",
	"ControllersWorkspaceCommitSelectionResponse":         "WorkspaceCommitSelectionResponse",
	"ControllersWorkspaceCommitConflictResponse":          "WorkspaceCommitConflictResponse",
	"ControllersWorkspaceBranchesResponse":                "WorkspaceBranchesResponse",
	"ControllersWorkspaceBranchResponse":                  "WorkspaceBranchResponse",
	"ControllersListPRFilesResponse":                      "ListPRFilesResponse",
	"ControllersWorkspaceFileSummary":                     "WorkspaceFileSummary",
	"ControllersWorkspaceFileSections":                    "WorkspaceFileSections",
	"ControllersWorkspaceCommitSummary":                   "WorkspaceCommitSummary",
	"ControllersWorkspaceSummary":                         "WorkspaceSummary",
	"ControllersEnsureCodexAccountsRequest":               "EnsureCodexAccountsRequest",
	"ControllersConsumeCodexAccountResetCreditRequest":    "ConsumeCodexAccountResetCreditRequest",
	"ControllersCodexAccountsResponse":                    "CodexAccountsResponse",
	"ControllersCodexDeviceReconciliationResponse":        "CodexDeviceReconciliationResponse",
	"ControllersCodexAccountResponse":                     "CodexAccountResponse",
	"ControllersCodexAuthenticationResponse":              "CodexAuthenticationResponse",
	"ControllersCodexAccountCapacityResponse":             "CodexAccountCapacityResponse",
	"ControllersCodexCapacityBucketResponse":              "CodexCapacityBucketResponse",
	"ControllersCodexCapacityWindowResponse":              "CodexCapacityWindowResponse",
	"ControllersCodexResetCreditsSummaryResponse":         "CodexResetCreditsSummaryResponse",
	"ControllersCodexAccountUsageSummaryResponse":         "CodexAccountUsageSummaryResponse",
	"ControllersCodexCapabilityObservationResponse":       "CodexCapabilityObservationResponse",
	"ControllersCodexAccountCapabilitiesResponse":         "CodexAccountCapabilitiesResponse",
	"ControllersCodexAccountLoginResponse":                "CodexAccountLoginResponse",
	"ControllersCodexActiveLoginResponse":                 "CodexActiveLoginResponse",
	"ControllersCodexAccountSwitchResponse":               "CodexAccountSwitchResponse",
	"ControllersCodexAccountSwitchPhase":                  "CodexAccountSwitchPhase",
	"ControllersStartCodexAccountSwitchRequest":           "StartCodexAccountSwitchRequest",
	"ControllersCodexAccountSwitchIDParam":                "CodexAccountSwitchIDParam",
	"DomainCodexCapacitySummary":                          "CodexCapacitySummary",
	"ControllersWorkspaceFileResponse":                    "WorkspaceFileResponse",
	"ControllersWorkspaceDiffRequest":                     "WorkspaceDiffRequest",
	"ControllersWorkspaceDiffDeferredResponse":            "WorkspaceDiffDeferredResponse",
	"ControllersWorkspaceDiffErrorResponse":               "WorkspaceDiffErrorResponse",
	"ControllersWorkspaceDiffGroupResponse":               "WorkspaceDiffGroupResponse",
	"ControllersWorkspaceDiffsResponse":                   "WorkspaceDiffsResponse",
	"ControllersWorkspaceFileRevisionResponse":            "WorkspaceFileRevisionResponse",
	"ControllersWorkspaceFileSearchResultResponse":        "WorkspaceFileSearchResultResponse",
	"ControllersWorkspaceFileSearchResponse":              "WorkspaceFileSearchResponse",
	"ControllersWorkspaceContentSearchHitResponse":        "WorkspaceContentSearchHitResponse",
	"ControllersWorkspaceContentSearchResponse":           "WorkspaceContentSearchResponse",
	"ControllersConversationSearchHitResponse":            "ConversationSearchHitResponse",
	"ControllersConversationSearchResponse":               "ConversationSearchResponse",
	"ControllersWorkspaceResolveQuery":                    "WorkspaceResolveQuery",
	"ControllersWorkspacePathResolutionResponse":          "WorkspacePathResolutionResponse",
	"ControllersWorkspaceTreeQuery":                       "WorkspaceTreeQuery",
	"ControllersListWorkspaceTreeResponse":                "ListWorkspaceTreeResponse",
	"ControllersListWorkspaceFilePathsResponse":           "ListWorkspaceFilePathsResponse",
	"ControllersWorkspaceTreeEntry":                       "WorkspaceTreeEntry",
	"ControllersListEditorsResponse":                      "ListEditorsResponse",
	"ControllersEditorSummary":                            "EditorSummary",
	"ControllersOpenSessionEditorRequest":                 "OpenSessionEditorRequest",
	"ControllersOpenSessionEditorResponse":                "OpenSessionEditorResponse",
	"ControllersArtifactFileRef":                          "ArtifactFileRef",
	"ControllersKillSessionResponse":                      "KillSessionResponse",
	"ControllersRollbackSessionResponse":                  "RollbackSessionResponse",
	"ControllersDeleteSessionResponse":                    "DeleteSessionResponse",
	"ControllersSendSessionMessageRequest":                "SendSessionMessageRequest",
	"ControllersSendSessionMessageResponse":               "SendSessionMessageResponse",
	"ControllersDelegateTaskRequest":                      "DelegateTaskRequest",
	"ControllersDelegateTaskResponse":                     "DelegateTaskResponse",
	"ControllersPrepareTaskResponse":                      "PrepareTaskResponse",
	"ControllersSetTaskAgentRequest":                      "SetTaskAgentRequest",
	"ControllersClaimPRResponse":                          "ClaimPRResponse",
	"ControllersClaimPRRequest":                           "ClaimPRRequest",
	"ControllersCreatePRSubscriptionRequest":              "CreatePRSubscriptionRequest",
	"ControllersCreatePRSubscriptionResponse":             "CreatePRSubscriptionResponse",
	"ControllersListPRSubscriptionsResponse":              "ListPRSubscriptionsResponse",
	"ControllersCancelPRSubscriptionResponse":             "CancelPRSubscriptionResponse",
	"ControllersPRSubscriptionDTO":                        "PRSubscription",
	"ControllersPRSubscriptionCurrentState":               "PRSubscriptionCurrentState",
	"ControllersSessionPRFacts":                           "SessionPRFacts",
	"ControllersSessionPRCheckCounts":                     "SessionPRCheckCounts",
	"ControllersSessionPRSummary":                         "SessionPRSummary",
	"ControllersSessionPRLabel":                           "SessionPRLabel",
	"ControllersSessionPRRequestedReviewer":               "SessionPRRequestedReviewer",
	"ControllersSessionPRCommit":                          "SessionPRCommit",
	"ControllersSessionPRThread":                          "SessionPRThread",
	"ControllersSessionPRComment":                         "SessionPRComment",
	"ControllersSessionPRReference":                       "SessionPRReference",
	"ControllersSessionPRCISummary":                       "SessionPRCISummary",
	"ControllersSessionPRFailingCheck":                    "SessionPRFailingCheck",
	"ControllersSessionPRCheck":                           "SessionPRCheck",
	"ControllersSessionPRReviewSummary":                   "SessionPRReviewSummary",
	"ControllersSessionPRReviewEntry":                     "SessionPRReviewEntry",
	"ControllersSessionPRUnresolvedReviewer":              "SessionPRUnresolvedReviewer",
	"ControllersSessionPRReviewCommentLink":               "SessionPRReviewCommentLink",
	"ControllersSessionPRMergeabilitySummary":             "SessionPRMergeabilitySummary",
	"ControllersSessionPRMergeQueueEntry":                 "SessionPRMergeQueueEntry",
	"ControllersSessionPRConflictFile":                    "SessionPRConflictFile",
	"ControllersListSessionPRsResponse":                   "ListSessionPRsResponse",
	"ControllersSetActivityRequest":                       "SetActivityRequest",
	"ControllersSetActivityResponse":                      "SetActivityResponse",
	"ControllersCodewhaleLifecycleWebhookRequest":         "CodewhaleLifecycleWebhookRequest",
	"ControllersCodewhaleLifecycleEvent":                  "CodewhaleLifecycleEvent",
	"ControllersSetReviewActivityRequest":                 "SetReviewActivityRequest",
	"ControllersSetReviewActivityResponse":                "SetReviewActivityResponse",
	"ControllersSpawnOrchestratorRequest":                 "SpawnOrchestratorRequest",
	"ControllersSpawnOrchestratorResponse":                "SpawnOrchestratorResponse",
	"ControllersOrchestratorResponse":                     "OrchestratorResponse",
	"AgentInventory":                                      "ListAgentsResponse",
	"AgentInfo":                                           "AgentInfo",
	"AgentProbeResult":                                    "ProbeAgentResponse",
	"AgentReadiness":                                      "AgentReadinessResponse",
	"ControllersEnsureAgentReadinessRequest":              "EnsureAgentReadinessRequest",
	"DomainAgentReadinessSnapshot":                        "AgentReadinessSnapshot",
	"DomainAgentInstallationObservation":                  "AgentInstallationObservation",
	"DomainAgentAuthDiagnostic":                           "AgentAuthDiagnostic",
	"DomainAgentAccountIdentity":                          "AgentAccountIdentity",
	"DomainAgentAccountBalance":                           "AgentAccountBalance",
	"DomainAgentIncludedUsage":                            "AgentIncludedUsage",
	"DomainAgentCreditAllowance":                          "AgentCreditAllowance",
	"DomainAgentCreditPool":                               "AgentCreditPool",
	"DomainAgentAuthenticationObservation":                "AgentAuthenticationObservation",
	// service/systemcheck: "SystemcheckReport" is a generic default name that
	// reads like an internal type, not a wire response — rename to match the
	// endpoint it serves, same treatment as AgentInventory above.
	"SystemcheckReport":             "SystemRequirementsResponse",
	"SystemcheckRequirement":        "SystemRequirement",
	"ControllersInstallTargetParam": "InstallTargetParam",
	// service/computeruse: the Cua Driver integration behind Settings and the computer-use tools.
	"ComputeruseStatus":                               "ComputerUseStatus",
	"ComputerusePermissions":                          "ComputerUsePermissions",
	"ComputeruseCallRequest":                          "ComputerUseCallRequest",
	"ComputeruseCallResult":                           "ComputerUseCallResult",
	"ComputeruseImage":                                "ComputerUseImage",
	"ControllersComputerUseDoctorResponse":            "ComputerUseDoctorResponse",
	"ComputeruseAgentTool":                            "ComputerUseAgentTool",
	"ControllersComputerUseAgentToolsResponse":        "ComputerUseAgentToolsResponse",
	"ComputeruseRemoteSettings":                       "ComputerUseRemoteSettings",
	"ComputeruseRemoteTarget":                         "ComputerUseRemoteTarget",
	"ComputeruseRemoteActivity":                       "ComputerUseRemoteActivity",
	"ControllersUpdateComputerUseRemoteDeviceRequest": "UpdateComputerUseRemoteDeviceRequest",
	"ComputeruseRemoteDevice":                         "ComputerUseRemoteDevice",
	"ComputeruseRemoteOffer":                          "RemoteComputerUseOffer",
	"ComputeruseRemoteCallRequest":                    "RemoteComputerUseCallRequest",
	"ComputeruseRemoteCallResult":                     "RemoteComputerUseCallResult",
	"ComputeruseRemoteImage":                          "RemoteComputerUseImage",
	"ComputeruseTimelineEntry":                        "ComputerUseTimelineEntry",
	"ControllersComputerUseTimelineResponse":          "ComputerUseTimelineResponse",
	"ControllersComputerUseSessionTargetResponse":     "ComputerUseSessionTargetResponse",
	// service/systeminstall: Job backs both StartInstallResponse and
	// InstallStatusResponse (they're the same Go type), so it reflects to one
	// shared component — name it after the domain concept, not either alias.
	"SysteminstallJob":                            "InstallJob",
	"SysteminstallProgress":                       "InstallProgress",
	"SysteminstallAgentPlan":                      "AgentInstallPlan",
	"SysteminstallAgentInstallMethod":             "AgentInstallMethod",
	"SysteminstallUpdateAdvisory":                 "AgentUpdateAdvisory",
	"SysteminstallUpdateInUse":                    "AgentUpdateInUse",
	"ControllersAgentUpdateAdvisoryQuery":         "AgentUpdateAdvisoryQuery",
	"ControllersAgentInstallerCatalogResponse":    "AgentInstallerCatalogResponse",
	"ControllersStartAgentInstallRequest":         "StartAgentInstallRequest",
	"ControllersAgentInstallJobsResponse":         "AgentInstallJobsResponse",
	"AgentauthAction":                             "AgentAuthAction",
	"AgentauthPlan":                               "AgentAuthPlan",
	"ControllersListAgentAuthPlansResponse":       "ListAgentAuthPlansResponse",
	"ControllersStartAgentAuthResponse":           "StartAgentAuthResponse",
	"ControllersAgentMCPServersResponse":          "AgentMCPServersResponse",
	"ControllersAddAgentMCPServerRequest":         "AddAgentMCPServerRequest",
	"ControllersAgentMCPServerRequest":            "AgentMCPServerRequest",
	"ControllersSetAgentMCPServerEnabledRequest":  "SetAgentMCPServerEnabledRequest",
	"ControllersFinishAgentMCPSignInRequest":      "FinishAgentMCPSignInRequest",
	"AgentmcpServer":                              "AgentMCPServer",
	"AgentmcpSignIn":                              "AgentMCPSignIn",
	"ControllersAgentEndpointResponse":            "AgentEndpointResponse",
	"HarnessendpointStatus":                       "AgentEndpointStatus",
	"HarnessendpointInput":                        "SetAgentEndpointRequest",
	"HarnessendpointAuthStyle":                    "AgentEndpointAuthStyle",
	"ControllersStartAgentUILoginRequest":         "StartAgentUILoginRequest",
	"ControllersSubmitAgentUILoginCodeRequest":    "SubmitAgentUILoginCodeRequest",
	"AgentauthLoginMethod":                        "AgentLoginMethod",
	"AgentauthLoginSnapshot":                      "AgentLoginSnapshot",
	"AgentauthProviderKey":                        "ProviderKey",
	"ProviderkeysCheckResult":                     "ProviderKeyCheck",
	"ControllersProviderKeyNameParam":             "ProviderKeyNameParam",
	"ControllersRemoveProviderKeyQuery":           "RemoveProviderKeyQuery",
	"ControllersListProviderKeysResponse":         "ListProviderKeysResponse",
	"ControllersSaveProviderKeyRequest":           "SaveProviderKeyRequest",
	"ControllersCheckProviderKeyRequest":          "CheckProviderKeyRequest",
	"AgentauthCatalogProvider":                    "CatalogProvider",
	"ControllersCatalogProviderParam":             "CatalogProviderParam",
	"ControllersListCatalogProvidersResponse":     "ListCatalogProvidersResponse",
	"ControllersListCatalogModelsResponse":        "ListCatalogModelsResponse",
	"ControllersRecordAgentSignInResponse":        "RecordAgentSignInResponse",
	"PortsAgentModelCatalog":                      "AgentModelsResponse",
	"PortsAgentModelEfforts":                      "AgentModelEffortsResponse",
	"PortsAgentModelInfo":                         "AgentModelInfo",
	"ControllersListNotificationsQuery":           "ListNotificationsQuery",
	"ControllersNotificationStreamQuery":          "NotificationStreamQuery",
	"ControllersNotificationIDParam":              "NotificationIDParam",
	"ControllersNotificationTarget":               "NotificationTarget",
	"ControllersNotificationResponse":             "NotificationResponse",
	"ControllersListNotificationsResponse":        "ListNotificationsResponse",
	"ControllersMarkNotificationReadRequest":      "MarkNotificationReadRequest",
	"ControllersNotificationEnvelope":             "NotificationEnvelope",
	"ControllersMarkAllNotificationsReadRequest":  "MarkAllNotificationsReadRequest",
	"ControllersMarkAllNotificationsReadResponse": "MarkAllNotificationsReadResponse",
	"ControllersCreateReportRequest":              "CreateReportRequest",
	"ControllersReportOutputRequest":              "ReportOutputRequest",
	"ControllersCreateReportResponse":             "CreateReportResponse",
	"ControllersCreateFollowUpRequest":            "CreateFollowUpRequest",
	"ControllersSendSlackMessageRequest":          "SendSlackMessageRequest",
	"ControllersSendSlackMessageResponse":         "SendSlackMessageResponse",
	"ControllersFollowUpResponse":                 "FollowUpResponse",
	"ControllersListFollowUpsResponse":            "ListFollowUpsResponse",
	"ControllersNeedsYouItemResponse":             "NeedsYouItem",
	"ControllersListNeedsYouResponse":             "ListNeedsYouResponse",
	"ControllersRoutineResponse":                  "RoutineResponse",
	"ControllersListRoutinesResponse":             "ListRoutinesResponse",
	"ControllersSessionFolderResponse":            "SessionFolderResponse",
	"ControllersListSessionFoldersResponse":       "ListSessionFoldersResponse",
	"ControllersCreateSessionFolderRequest":       "CreateSessionFolderRequest",
	"ControllersCreateSessionFolderResponse":      "CreateSessionFolderResponse",
	"ControllersRenameSessionFolderRequest":       "RenameSessionFolderRequest",
	"ControllersSessionFolderEnvelope":            "SessionFolderEnvelope",
	"ControllersAssignSessionFolderRequest":       "AssignSessionFolderRequest",
	"ControllersReportOutputResponse":             "ReportOutputResponse",
	"ControllersReportResponse":                   "ReportResponse",
	"ControllersListReportsResponse":              "ListReportsResponse",
	"ControllersClearNotificationsResponse":       "ClearNotificationsResponse",
	"ControllersUsageHookMetadata":                "UsageHookMetadata",
	"ControllersListUsageSessionsQuery":           "ListUsageSessionsQuery",
	"ControllersUsageLimitHistoryRequest":         "UsageLimitHistoryRequest",
	"ControllersUsagePriceOverride":               "UsagePriceOverride",
	"ControllersUsagePricesRequest":               "UsagePricesRequest",
	"ControllersUsagePricesResponse":              "UsagePricesResponse",
	"ControllersUsageLimitHistoryResponse":        "UsageLimitHistoryResponse",
	"ControllersUsageLimitWindowsQuery":           "UsageLimitWindowsQuery",
	"ControllersUsageLimitWindowsResponse":        "UsageLimitWindowsResponse",
	"DomainUsageLimitLogin":                       "UsageLimitLogin",
	"DomainUsageLimitSpan":                        "UsageLimitSpan",
	"DomainUsageLimitPoint":                       "UsageLimitPoint",
	"ControllersUsageReportQuery":                 "UsageReportQuery",
	"ControllersUsageReportResponse":              "UsageReportResponse",
	"ControllersUsageReportRowResponse":           "UsageReportRowResponse",
	"ControllersUsageReportSessionResponse":       "UsageReportSessionResponse",
	"ControllersEstimatedCostResponse":            "EstimatedCostResponse",
	"ControllersCompactSessionUsageResponse":      "CompactSessionUsageResponse",
	"ControllersListSessionMemoryResponse":        "ListSessionMemoryResponse",
	"ControllersSessionMemoryResponse":            "SessionMemoryResponse",
	"ControllersSessionMemoryProcessResponse":     "SessionMemoryProcessResponse",
	"ControllersSystemMemoryResponse":             "SystemMemoryResponse",
	"ControllersAppMemoryResponse":                "AppMemoryResponse",
	"ControllersMemoryPressureResponse":           "MemoryPressureResponse",
	"ControllersSessionActivityResponse":          "SessionActivityResponse",
	"ControllersSessionStepResponse":              "SessionStepResponse",
	"ControllersListCompactSessionUsageResponse":  "ListCompactSessionUsageResponse",
	// httpd/controllers — standalone shell terminal wire envelopes
	"ControllersShellTerminalHandleIDParam":            "ShellTerminalHandleIDParam",
	"ControllersOpenShellTerminalRequest":              "OpenShellTerminalRequest",
	"ControllersUpdateShellTerminalRequest":            "UpdateShellTerminalRequest",
	"ControllersReopenShellTerminalRequest":            "ReopenShellTerminalRequest",
	"ControllersShellTerminalResponse":                 "ShellTerminalResponse",
	"ControllersListShellTerminalsResponse":            "ListShellTerminalsResponse",
	"ControllersTerminalShellResponse":                 "TerminalShellResponse",
	"ControllersTerminalShellsResponse":                "TerminalShellsResponse",
	"ControllersTerminalShellCheckResponse":            "TerminalShellCheckResponse",
	"ControllersShellTerminalEnvelope":                 "ShellTerminalEnvelope",
	"ControllersOpenCodexAccountLoginTerminalResponse": "OpenCodexAccountLoginTerminalResponse",
	"ControllersCodexAccountLoginTerminalResponse":     "CodexAccountLoginTerminalResponse",
	"ControllersAccessGrantResponse":                   "AccessGrantResponse",
	"ControllersWhoamiResponse":                        "WhoamiResponse",
	"ControllersAccessActionResponse":                  "AccessActionResponse",
	"ControllersListAccessActionsResponse":             "ListAccessActionsResponse",
	"ControllersAccessActionDetailResponse":            "AccessActionDetailResponse",
	"ControllersAccessActionEnvelope":                  "AccessActionEnvelope",
	"ControllersAccessActionIDParam":                   "AccessActionIDParam",
	"ControllersAccessCheckRequest":                    "AccessCheckRequest",
	"ControllersAccessCheckTarget":                     "AccessCheckTarget",
	"ControllersAccessCheckResponse":                   "AccessCheckResponse",
	"ControllersAccessTokenResponse":                   "AccessTokenResponse",
	"ControllersListAccessTokensResponse":              "ListAccessTokensResponse",
	"ControllersCreateAccessTokenRequest":              "CreateAccessTokenRequest",
	"ControllersCreateAccessTokenResponse":             "CreateAccessTokenResponse",
	"ControllersAccessTokenIDParam":                    "AccessTokenIDParam",
	// httpd/controllers — connector wire envelopes
	"ControllersConnectorIDParam":                      "ConnectorIDParam",
	"ControllersConnectorRequest":                      "ConnectorRequest",
	"ControllersConnectorStatusDetail":                 "ConnectorStatusDetail",
	"ControllersConnectorResponse":                     "ConnectorResponse",
	"ControllersListConnectorsResponse":                "ListConnectorsResponse",
	"ControllersConnectorEnvelope":                     "ConnectorEnvelope",
	"ControllersConnectorSignInResponse":               "ConnectorSignInResponse",
	"ControllersFinishConnectorSignInRequest":          "FinishConnectorSignInRequest",
	"ControllersSessionConnectorResponse":              "SessionConnectorResponse",
	"ControllersListSessionConnectorsResponse":         "ListSessionConnectorsResponse",
	"ControllersConnectorImportCandidateResponse":      "ConnectorImportCandidateResponse",
	"ControllersListConnectorImportCandidatesResponse": "ListConnectorImportCandidatesResponse",
	"ControllersImportConnectorsRequest":               "ImportConnectorsRequest",
	"ControllersConnectorProposalRequest":              "ConnectorProposalRequest",
	"ControllersConnectorProposalResponse":             "ConnectorProposalResponse",
	"ControllersConnectorProposalEnvelope":             "ConnectorProposalEnvelope",
	"ControllersListConnectorProposalsResponse":        "ListConnectorProposalsResponse",
	"ControllersApproveConnectorProposalRequest":       "ApproveConnectorProposalRequest",
	"ControllersApproveConnectorProposalResponse":      "ApproveConnectorProposalResponse",
	"ControllersBotIDParam":                            "BotIDParam",
	"ControllersBotRepoRequest":                        "BotRepoRequest",
	"ControllersCreateBotRequest":                      "CreateBotRequest",
	"ControllersUpdateBotRequest":                      "UpdateBotRequest",
	"ControllersReplaceBotReposRequest":                "ReplaceBotReposRequest",
	"ControllersSetBotObjectiveRequest":                "SetBotObjectiveRequest",
	"ControllersBotRepoResponse":                       "BotRepoResponse",
	"ControllersBotResponse":                           "BotResponse",
	"ControllersBotEnvelope":                           "BotEnvelope",
	"ControllersListBotsResponse":                      "ListBotsResponse",
	"DomainBotSettings":                                "BotSettings",
	"DomainBotRepoSetup":                               "BotRepoSetup",
	// httpd/controllers — bot folder wire envelopes
	"ControllersBotFolderPathRequest":      "BotFolderPathRequest",
	"ControllersInitBotFolderRequest":      "InitBotFolderRequest",
	"ControllersBotFolderGitHubRemote":     "BotFolderGitHubRemote",
	"ControllersSetBotFolderRemoteRequest": "SetBotFolderRemoteRequest",
	"ControllersBotFolderResponse":         "BotFolderResponse",
	"ControllersBotFolderEnvelope":         "BotFolderEnvelope",
	"ControllersBotRepoCheckEnvelope":      "BotRepoCheckEnvelope",
	"ControllersBotRepoPlanEnvelope":       "BotRepoPlanEnvelope",
	"ControllersBotRepoSetupEnvelope":      "BotRepoSetupEnvelope",
	"ControllersBotRepoSetupStreamEvent":   "BotRepoSetupStreamEvent",
	// httpd/controllers — PR wire envelopes
	"ControllersMergePRRequest":             "MergePRRequest",
	"ControllersPRStackLayerResponse":       "PRStackLayerResponse",
	"ControllersPRStackResponse":            "PRStackResponse",
	"ControllersPRStackParentResponse":      "PRStackParentResponse",
	"ControllersPRStackQuery":               "PRStackQuery",
	"ControllersGetPRStackResponse":         "GetPRStackResponse",
	"ControllersAddPRToStackRequest":        "AddPRToStackRequest",
	"ControllersLoadPRDetailsRequest":       "LoadPRDetailsRequest",
	"ControllersPRStackHead":                "PRStackHead",
	"ControllersMergePRStackRequest":        "MergePRStackRequest",
	"ControllersMergePRStackResponse":       "MergePRStackResponse",
	"ControllersMergePRResponse":            "MergePRResponse",
	"ControllersDequeuePRRequest":           "DequeuePRRequest",
	"ControllersDequeuePRResponse":          "DequeuePRResponse",
	"ControllersResolveCommentsRequest":     "ResolveCommentsRequest",
	"ControllersResolveCommentsResponse":    "ResolveCommentsResponse",
	"ControllersChangePRStateRequest":       "ChangePRStateRequest",
	"ControllersChangePRStateResponse":      "ChangePRStateResponse",
	"ControllersPostPRCommentRequest":       "PostPRCommentRequest",
	"ControllersPostPRCommentResponse":      "PostPRCommentResponse",
	"ControllersPRCommentAttachment":        "PRCommentAttachment",
	"ControllersPRAttachmentAccessResponse": "PRAttachmentAccessResponse",
	"ControllersPRMergeAccessResponse":      "PRMergeAccessResponse",
	// httpd/controllers — review wire envelopes
	"ControllersAutoReviewDecision":    "AutoReviewDecision",
	"ControllersListReviewsResponse":   "ListReviewsResponse",
	"ControllersReviewRunResponse":     "ReviewRunResponse",
	"ControllersTriggerReviewResponse": "TriggerReviewResponse",
	"ControllersCancelReviewResponse":  "CancelReviewResponse",
	"ControllersKillReviewResponse":    "KillReviewResponse",
	"ControllersRestoreReviewResponse": "RestoreReviewResponse",
	"ControllersSubmitReviewItem":      "SubmitReviewItem",
	"ControllersSubmitReviewInput":     "SubmitReviewInput",
	// domain review entities
	"DomainReviewRun":                  "ReviewRun",
	"ReviewPRReviewState":              "PRReviewState",
	"SessionimportCandidate":           "SessionImportCandidate",
	"SessionimportPreview":             "SessionImportPreview",
	"SessionimportResult":              "SessionImportResult",
	"ControllersSessionImportRequest":  "SessionImportRequest",
	"ControllersSessionImportResponse": "SessionImportResponse",
	// httpd/controllers: import wire envelopes
	"ControllersImportStatusResponse": "ImportStatusResponse",
	"ControllersImportRunResponse":    "ImportRunResponse",
	// service/importer: project import onboarding DTOs
	"ImporterImportValidationInput":         "ImportValidationInput",
	"ImporterImportValidationResult":        "ImportValidationResult",
	"ImporterRepoGitStatus":                 "RepoGitStatus",
	"ImporterGitPreparationInput":           "GitPreparationInput",
	"ImporterGitPreparationResult":          "GitPreparationResult",
	"ImporterGitPreparationEvent":           "GitPreparationEvent",
	"ImporterGitHubRepositoryPreparation":   "GitHubRepositoryPreparation",
	"ImporterGitRepositoryPreparationInput": "GitRepositoryPreparationInput",
	// httpd/controllers: dev wire envelopes
	"ControllersDevImportProjectsRequest":  "DevImportProjectsRequest",
	"ControllersDevImportProjectsResponse": "DevImportProjectsResponse",
	// httpd/controllers: mobile wire envelopes
	"ControllersMobileStatusResponse":             "MobileStatusResponse",
	"ControllersSetBrowserRemoteAccessRequest":    "SetBrowserRemoteAccessRequest",
	"ControllersSetUseTailscaleRequest":           "SetUseTailscaleRequest",
	"MobilebridgeEndpoint":                        "MobileEndpoint",
	"MobilebridgeTunnelStatus":                    "MobileTunnelStatus",
	"ControllersIdentityResponse":                 "IdentityResponse",
	"ControllersRemoteHostUpdateResponse":         "RemoteHostUpdateResponse",
	"ControllersEndpointsResponse":                "EndpointsResponse",
	"ControllersLinkPreviewQuery":                 "LinkPreviewQuery",
	"ControllersLinkPreviewResponse":              "LinkPreviewResponse",
	"ControllersPRPreviewQuery":                   "PRPreviewQuery",
	"ControllersPRPreviewResponse":                "PRPreviewResponse",
	"ControllersSessionSearchQuery":               "SessionSearchQuery",
	"ControllersSessionSearchResponse":            "SessionSearchResponse",
	"ControllersSessionSearchResult":              "SessionSearchResult",
	"ControllersSessionSearchHighlight":           "SessionSearchHighlight",
	"ControllersSessionSearchCoverage":            "SessionSearchCoverage",
	"ControllersSessionSearchIndexStatusResponse": "SessionSearchIndexStatusResponse",
	"ControllersMobileDeviceResponse":             "MobileDeviceResponse",
	"ControllersMobileDevicesResponse":            "MobileDevicesResponse",
	"ControllersMobileDeviceIDParam":              "MobileDeviceIDParam",
	"ControllersPushPairingIDParam":               "PushPairingIDParam",
	// devimport report
	"DevimportReport":   "DevImportProjectsReport",
	"DevimportConflict": "DevImportProjectsConflict",
	// httpd/controllers: push-device wire envelopes
	"ControllersRegisterPushDeviceRequest":    "RegisterPushDeviceRequest",
	"ControllersReportAttentionRequest":       "ReportAttentionRequest",
	"ControllersAttentionNotifications":       "AttentionNotifications",
	"ControllersPushDeviceNotifications":      "PushDeviceNotifications",
	"ControllersPushDeviceEnvelope":           "PushDeviceEnvelope",
	"ControllersPushDeviceResponse":           "PushDeviceResponse",
	"ControllersUnregisterPushDeviceResponse": "UnregisterPushDeviceResponse",
	"ControllersPutWebhookRequest":            "PutWebhookRequest",
	"ControllersWebhookResponse":              "WebhookResponse",
	"ControllersWebhookTestResponse":          "WebhookTestResponse",
	// legacyimport report
	"LegacyimportReport": "ImportReport",
	// service/project entities + DTOs
	"ProjectProject":                    "Project",
	"ProjectSummary":                    "ProjectSummary",
	"ProjectDegraded":                   "DegradedProject",
	"ProjectAddInput":                   "AddProjectInput",
	"ProjectCloneInput":                 "CloneProjectInput",
	"ProjectClonePreparationResult":     "ClonePreparationResult",
	"ProjectCloneDestination":           "CloneDestination",
	"ProjectCloneProgress":              "CloneProgress",
	"ProjectInitializeRepositoryInput":  "InitializeRepositoryInput",
	"ProjectInitializeRepositoryResult": "InitializeRepositoryResult",
	"ProjectRemoveResult":               "RemoveProjectResult",
	"ProjectSetPermissionsInput":        "SetProjectPermissionsInput",
	"ProjectSetReviewsInput":            "SetProjectReviewsInput",
	"ProjectSetInstructionsInput":       "SetProjectInstructionsInput",
	"ProjectSetConfigInput":             "SetProjectConfigInput",
	"ProjectUpdateSettingsInput":        "UpdateProjectSettingsInput",
	"ProjectWorkspaceRepo":              "WorkspaceRepo",
	"ProjectAddRepoInput":               "AddProjectRepoInput",
	"ProjectUpdateRepoInput":            "UpdateProjectRepoInput",
	"ControllersProjectReposResponse":   "ProjectReposResponse",
	"DomainWorkspaceRepoSetup":          "WorkspaceRepoSetup",
	"ProjectSetIdentityInput":           "SetOrchestratorIdentityInput",
	"SessionEnsureChatInput":            "EnsureChatOrchestratorInput",
	"SessionEnsureChatResult":           "EnsureChatOrchestratorResult",
	"ProjectIdentityView":               "OrchestratorIdentityView",
	"DomainOrchestratorIdentity":        "OrchestratorIdentity",
	"DomainOrchestratorRoutine":         "OrchestratorRoutine",
	"SessionWorkspaceFileStatus":        "WorkspaceFileStatus",
	// httpd/controllers: GitHub PAT wire envelopes
	"ControllersPutGitHubPATRequest": "PutGitHubPATRequest",
	"GithubpatRepo":                  "GitHubRepo",
}

// markRequestBodyRequired sets requestBody.required: true on the operation's
// JSON body. swaggest leaves it absent (== optional) for AddReqStructure bodies.
// setRawRequestBody declares a required request body of raw bytes, which the
// reflector has no struct form for: a file streamed as the whole body.
func setRawRequestBody(spec *openapi31.Spec, method, path, contentType string) error {
	var item openapi31.PathItem
	if spec.Paths != nil {
		item = spec.Paths.MapOfPathItemValues[path]
	}
	operation := map[string]*openapi31.Operation{http.MethodPost: item.Post, http.MethodPut: item.Put}[method]
	if operation == nil {
		return fmt.Errorf("raw request body for %s %s: only a POST or PUT operation is supported", method, path)
	}
	// OpenAPI 3.1 describes raw bytes by the media type with no schema;
	// "type: string, format: binary" would type the body as a string, which a
	// typed client cannot fill from a File or Blob without reading it whole.
	body := openapi31.RequestBody{Content: map[string]openapi31.MediaType{contentType: {}}}
	body.WithRequired(true)
	operation.RequestBody = &openapi31.RequestBodyOrReference{RequestBody: &body}
	return nil
}

func markRequestBodyRequired(cor openapi.ContentOrReference) {
	if rb, ok := cor.(*openapi31.RequestBodyOrReference); ok && rb.RequestBody != nil {
		rb.RequestBody.WithRequired(true)
	}
}

// nonNullableSlices drops the "null" that swaggest unions into every Go slice
// type (a nil slice marshals as JSON null). A required array field should be
// `T[]`, not `T[] | null`; the handlers normalise nil to an empty slice, so
// null never reaches the wire. Byte slices (base64 strings) are left alone.
func nonNullableSlices(p jsonschema.InterceptNullabilityParams) {
	if !p.NullAdded || p.Type == nil || p.Type.Kind() != reflect.Slice {
		return
	}
	if p.Type.Elem().Kind() == reflect.Uint8 {
		return
	}
	p.Schema.TypeEns().WithSimpleTypes(jsonschema.Array)
	p.Schema.Type.SliceOfSimpleTypeValues = nil
}

// validNullableReferenceUnions removes the original concrete type left beside
// an enveloped null-or-reference anyOf. Keeping that sibling type would apply
// it conjunctively and reject null despite the explicit null branch.
func validNullableReferenceUnions(p jsonschema.InterceptNullabilityParams) {
	if p.Schema.Type == nil || len(p.Schema.AnyOf) == 0 {
		return
	}
	for _, option := range p.Schema.AnyOf {
		if option.TypeObject != nil && option.TypeObject.HasType(jsonschema.Null) {
			p.Schema.Type = nil
			return
		}
	}
}

// requiredFromJSONTag marks a property required when its json tag has neither
// `omitempty` nor `omitzero` (the Go convention for "always present"). Runs after default
// processing so ParentSchema exists; skips fields without a json tag (e.g. path
// params, which swaggest marks required on their own).
func requiredFromJSONTag(p jsonschema.InterceptPropParams) error {
	if !p.Processed || p.ParentSchema == nil {
		return nil
	}
	jsonTag := p.Field.Tag.Get("json")
	if jsonTag == "" || jsonTag == "-" {
		return nil
	}
	parts := strings.Split(jsonTag, ",")
	name := parts[0]
	if name == "" {
		name = p.Name
	}
	for _, opt := range parts[1:] {
		if opt == "omitempty" || opt == "omitzero" {
			return nil
		}
	}
	for _, existing := range p.ParentSchema.Required {
		if existing == name {
			return nil
		}
	}
	p.ParentSchema.Required = append(p.ParentSchema.Required, name)
	return nil
}

// itemLengthFromTags publishes the length limits on each string of a []string
// field from its itemMinLength and itemMaxLength tags. swaggest's own
// minLength/maxLength tags describe the field itself, which for a slice is the
// array, so they cannot say this.
func itemLengthFromTags(p jsonschema.InterceptPropParams) error {
	if !p.Processed || p.PropertySchema == nil {
		return nil
	}
	minTag, maxTag := p.Field.Tag.Get("itemMinLength"), p.Field.Tag.Get("itemMaxLength")
	if minTag == "" && maxTag == "" {
		return nil
	}
	items := p.PropertySchema.Items
	if items == nil || items.SchemaOrBool == nil || items.SchemaOrBool.TypeObject == nil {
		return fmt.Errorf("%s: itemMinLength and itemMaxLength need a slice of strings", p.Name)
	}
	item := items.SchemaOrBool.TypeObject
	if minTag != "" {
		n, err := strconv.ParseInt(minTag, 10, 64)
		if err != nil {
			return fmt.Errorf("%s: itemMinLength: %w", p.Name, err)
		}
		item.WithMinLength(n)
	}
	if maxTag != "" {
		n, err := strconv.ParseInt(maxTag, 10, 64)
		if err != nil {
			return fmt.Errorf("%s: itemMaxLength: %w", p.Name, err)
		}
		item.WithMaxLength(n)
	}
	return nil
}

// --- operation registry -----------------------------------------------------

type respUnit struct {
	status int
	body   any
}

type operation struct {
	method, path, id, summary string
	tag                       string
	pathParams                []any  // path/query param containers (e.g. ProjectIDParam)
	reqBody                   any    // JSON request body struct, nil when the op takes none
	rawReqBody                string // content type of a required raw-bytes body, in place of reqBody
	// optionalReqBody declares the body without marking it required, for the
	// handlers that accept an empty body as a meaningful default.
	optionalReqBody bool
	resps           []respUnit
	contentTypes    map[int]string // optional non-JSON response content types by status
}

func operations() []operation {
	ops := append([]operation{}, eventOperations()...)
	ops = append(ops, agentOperations()...)
	ops = append(ops, projectOperations()...)
	ops = append(ops, sessionOperations()...)
	ops = append(ops, automationOperations()...)
	ops = append(ops, goalOperations()...)
	ops = append(ops, prOperations()...)
	ops = append(ops, reviewOperations()...)
	ops = append(ops, notificationOperations()...)
	ops = append(ops, reportOperations()...)
	ops = append(ops, followUpOperations()...)
	ops = append(ops, slackSendOperations()...)
	ops = append(ops, routineOperations()...)
	ops = append(ops, sessionFolderOperations()...)
	ops = append(ops, usageOperations()...)
	ops = append(ops, pushOperations()...)
	ops = append(ops, webhookOperations()...)
	ops = append(ops, attentionOperations()...)
	ops = append(ops, importOperations()...)
	ops = append(ops, fsOperations()...)
	ops = append(ops, devOperations()...)
	ops = append(ops, mobileOperations()...)
	ops = append(ops, awakeOperations()...)
	ops = append(ops, mobileDeviceOperations()...)
	ops = append(ops, browserOperations()...)
	ops = append(ops, deviceOperations()...)
	ops = append(ops, storageOperations()...)
	ops = append(ops, paneOperations()...)
	ops = append(ops, cloudSuggestionOperations()...)
	ops = append(ops, shellTerminalOperations()...)
	ops = append(ops, repoSetupOperations()...)
	ops = append(ops, connectorOperations()...)
	ops = append(ops, systemOperations()...)
	ops = append(ops, computerUseOperations()...)
	ops = append(ops, dictationOperations()...)
	ops = append(ops, remoteComputerUseOperations()...)
	ops = append(ops, identityOperations()...)
	ops = append(ops, endpointsOperations()...)
	ops = append(ops, hostUpdateOperations()...)
	ops = append(ops, telemetryIdentityOperations()...)
	ops = append(ops, linkPreviewOperations()...)
	ops = append(ops, prPreviewOperations()...)
	ops = append(ops, sessionSearchOperations()...)
	ops = append(ops, accessOperations()...)
	return ops
}

func accessOperations() []operation {
	tokenErrors := []respUnit{
		{http.StatusBadRequest, envelope.APIError{}},
		{http.StatusForbidden, envelope.APIError{}},
		{http.StatusNotFound, envelope.APIError{}},
		{http.StatusInternalServerError, envelope.APIError{}},
		{http.StatusNotImplemented, envelope.APIError{}},
	}
	return []operation{
		{method: http.MethodGet, path: "/api/v1/access/whoami", id: "getAccessWhoami", tag: "access", summary: "Show who the daemon takes the caller to be, and its grant", resps: []respUnit{{http.StatusOK, controllers.WhoamiResponse{}}, {http.StatusUnauthorized, envelope.APIError{}}}},
		{method: http.MethodGet, path: "/api/v1/access/actions", id: "listAccessActions", tag: "access", summary: "List the actions a caller with a grant can run", resps: []respUnit{{http.StatusOK, controllers.ListAccessActionsResponse{}}, {http.StatusUnauthorized, envelope.APIError{}}}},
		{method: http.MethodGet, path: "/api/v1/access/actions/{actionId}", id: "getAccessAction", tag: "access", summary: "Show one catalog action with its input shape", pathParams: []any{controllers.AccessActionIDParam{}}, resps: []respUnit{{http.StatusOK, controllers.AccessActionEnvelope{}}, {http.StatusUnauthorized, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}}},
		{method: http.MethodPost, path: "/api/v1/access/check", id: "checkAccess", tag: "access", summary: "Say whether the caller may run a call, without running it", reqBody: controllers.AccessCheckRequest{}, resps: []respUnit{{http.StatusOK, controllers.AccessCheckResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusUnauthorized, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}}},
		{method: http.MethodGet, path: "/api/v1/access/tokens", id: "listAccessTokens", tag: "access", summary: "List this machine's agent tokens", resps: append([]respUnit{{http.StatusOK, controllers.ListAccessTokensResponse{}}}, tokenErrors...)},
		{method: http.MethodPost, path: "/api/v1/access/tokens", id: "createAccessToken", tag: "access", summary: "Create a named agent token with a grant", reqBody: controllers.CreateAccessTokenRequest{}, resps: append([]respUnit{{http.StatusCreated, controllers.CreateAccessTokenResponse{}}}, tokenErrors...)},
		{method: http.MethodDelete, path: "/api/v1/access/tokens/{tokenId}", id: "revokeAccessToken", tag: "access", summary: "Revoke an agent token by id or name", pathParams: []any{controllers.AccessTokenIDParam{}}, resps: append([]respUnit{{http.StatusNoContent, nil}}, tokenErrors...)},
	}
}

func automationOperations() []operation {
	id := []any{controllers.AutomationIDParam{}}
	commonErrors := []respUnit{
		{http.StatusBadRequest, envelope.APIError{}},
		{http.StatusForbidden, envelope.APIError{}},
		{http.StatusNotFound, envelope.APIError{}},
		{http.StatusInternalServerError, envelope.APIError{}},
		{http.StatusNotImplemented, envelope.APIError{}},
	}
	return []operation{
		{method: http.MethodGet, path: "/api/v1/automations", id: "listAutomations", tag: "automations", summary: "List recurring automations", pathParams: []any{controllers.ListAutomationsQuery{}}, resps: append([]respUnit{{http.StatusOK, controllers.ListAutomationsResponse{}}}, commonErrors...)},
		{method: http.MethodPost, path: "/api/v1/automations", id: "createAutomation", tag: "automations", summary: "Create a recurring automation", reqBody: controllers.CreateAutomationRequest{}, resps: append([]respUnit{{http.StatusCreated, controllers.AutomationEnvelope{}}}, commonErrors...)},
		{method: http.MethodGet, path: "/api/v1/automations/{automationId}", id: "getAutomation", tag: "automations", summary: "Get one recurring automation", pathParams: id, resps: append([]respUnit{{http.StatusOK, controllers.AutomationEnvelope{}}}, commonErrors...)},
		{method: http.MethodPatch, path: "/api/v1/automations/{automationId}", id: "updateAutomation", tag: "automations", summary: "Update a recurring automation", pathParams: id, reqBody: controllers.UpdateAutomationRequest{}, resps: append([]respUnit{{http.StatusOK, controllers.AutomationEnvelope{}}}, commonErrors...)},
		{method: http.MethodDelete, path: "/api/v1/automations/{automationId}", id: "deleteAutomation", tag: "automations", summary: "Delete an automation and its run history", pathParams: id, resps: append([]respUnit{{http.StatusNoContent, nil}}, commonErrors...)},
		{method: http.MethodPost, path: "/api/v1/automations/{automationId}/run", id: "runAutomation", tag: "automations", summary: "Queue one manual run of an automation now", pathParams: id, resps: append([]respUnit{{http.StatusAccepted, controllers.AutomationRunEnvelope{}}, {http.StatusConflict, envelope.APIError{}}}, commonErrors...)},
		{method: http.MethodGet, path: "/api/v1/automations/{automationId}/runs", id: "listAutomationRuns", tag: "automations", summary: "List durable automation run history", pathParams: []any{controllers.AutomationIDParam{}, controllers.ListAutomationRunsQuery{}}, resps: append([]respUnit{{http.StatusOK, controllers.ListAutomationRunsResponse{}}}, commonErrors...)},
	}
}

// goalOperations declares the goal planner routes. Must stay 1:1 with the
// routes GoalsController.Register mounts (enforced by the parity test).
func goalOperations() []operation {
	id := []any{controllers.GoalIDParam{}}
	step := []any{controllers.GoalStepParam{}}
	errs := []respUnit{
		{http.StatusBadRequest, envelope.APIError{}},
		{http.StatusNotFound, envelope.APIError{}},
		{http.StatusConflict, envelope.APIError{}},
		{http.StatusInternalServerError, envelope.APIError{}},
		{http.StatusNotImplemented, envelope.APIError{}},
	}
	goal := func(status int) []respUnit { return append([]respUnit{{status, controllers.GoalEnvelope{}}}, errs...) }
	return []operation{
		{method: http.MethodGet, path: "/api/v1/goals", id: "listGoals", tag: "goals", summary: "List goals with their plans", pathParams: []any{controllers.ListGoalsQuery{}}, resps: append([]respUnit{{http.StatusOK, controllers.ListGoalsResponse{}}}, errs...)},
		{method: http.MethodPost, path: "/api/v1/goals", id: "createGoal", tag: "goals", summary: "Create a goal and ask the project's orchestrator to plan it", reqBody: controllers.CreateGoalRequest{}, resps: goal(http.StatusCreated)},
		{method: http.MethodGet, path: "/api/v1/goals/{goalId}", id: "getGoal", tag: "goals", summary: "Get one goal with its plan and derived step statuses", pathParams: id, resps: goal(http.StatusOK)},
		{method: http.MethodPatch, path: "/api/v1/goals/{goalId}", id: "updateGoal", tag: "goals", summary: "Edit a goal's text and checkpoints", pathParams: id, reqBody: controllers.UpdateGoalRequest{}, resps: goal(http.StatusOK)},
		{method: http.MethodDelete, path: "/api/v1/goals/{goalId}", id: "deleteGoal", tag: "goals", summary: "Delete a goal and its plan; its workers are left alone", pathParams: id, resps: append([]respUnit{{http.StatusNoContent, nil}}, errs...)},
		{method: http.MethodPost, path: "/api/v1/goals/{goalId}/start", id: "startGoal", tag: "goals", summary: "Approve the plan or resume, letting workers start", pathParams: id, resps: goal(http.StatusOK)},
		{method: http.MethodPost, path: "/api/v1/goals/{goalId}/pause", id: "pauseGoal", tag: "goals", summary: "Stop new workers from starting", pathParams: id, resps: goal(http.StatusOK)},
		{method: http.MethodPost, path: "/api/v1/goals/{goalId}/cancel", id: "cancelGoal", tag: "goals", summary: "Cancel a goal", pathParams: id, resps: goal(http.StatusOK)},
		{method: http.MethodPost, path: "/api/v1/goals/{goalId}/replan", id: "replanGoal", tag: "goals", summary: "Ask the orchestrator to plan the goal again", pathParams: id, resps: goal(http.StatusOK)},
		{method: http.MethodPut, path: "/api/v1/goals/{goalId}/plan", id: "setGoalPlan", tag: "goals", summary: "Write the plan, matching steps by key", pathParams: id, reqBody: controllers.SetGoalPlanRequest{}, resps: goal(http.StatusOK)},
		{method: http.MethodPost, path: "/api/v1/goals/{goalId}/steps", id: "addGoalStep", tag: "goals", summary: "Add a step to the plan", pathParams: id, reqBody: controllers.GoalStepInput{}, resps: goal(http.StatusCreated)},
		{method: http.MethodPatch, path: "/api/v1/goals/{goalId}/steps/{stepId}", id: "updateGoalStep", tag: "goals", summary: "Edit a step or record its outcome", pathParams: step, reqBody: controllers.UpdateGoalStepRequest{}, resps: goal(http.StatusOK)},
		{method: http.MethodDelete, path: "/api/v1/goals/{goalId}/steps/{stepId}", id: "deleteGoalStep", tag: "goals", summary: "Remove a step no worker has served", pathParams: step, resps: goal(http.StatusOK)},
		{method: http.MethodPost, path: "/api/v1/goals/{goalId}/steps/{stepId}/retry", id: "retryGoalStep", tag: "goals", summary: "Start a fresh attempt at a step", pathParams: step, resps: goal(http.StatusOK)},
	}
}

// sessionSearchOperations declares the ranked search over past sessions. Must
// stay 1:1 with the routes SessionSearchController.Register mounts (enforced by
// the parity test).
func sessionSearchOperations() []operation {
	commonErrors := []respUnit{
		{http.StatusBadRequest, envelope.APIError{}},
		{http.StatusInternalServerError, envelope.APIError{}},
		{http.StatusNotImplemented, envelope.APIError{}},
	}
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/search/sessions", id: "searchSessions", tag: "sessions",
			summary:    "Search past sessions by title, message text, tool output, and touched file paths",
			pathParams: []any{controllers.SessionSearchQuery{}},
			resps: append([]respUnit{
				{http.StatusOK, controllers.SessionSearchResponse{}},
			}, commonErrors...),
		},
		{
			method: http.MethodGet, path: "/api/v1/search/index-status", id: "getSessionSearchIndexStatus", tag: "sessions",
			summary: "Report what the session search index covers",
			resps: append([]respUnit{
				{http.StatusOK, controllers.SessionSearchIndexStatusResponse{}},
			}, commonErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/search/reindex", id: "reindexSessionSearch", tag: "sessions",
			summary: "Empty the session search index and rebuild it from scratch in the background",
			resps: append([]respUnit{
				{http.StatusAccepted, controllers.SessionSearchIndexStatusResponse{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			}, commonErrors...),
		},
	}
}

// linkPreviewOperations declares the server-side link unfurl. Must stay 1:1
// with the routes LinkPreviewController.Register mounts (enforced by the
// parity test).
func linkPreviewOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/link-preview", id: "getLinkPreview", tag: "link-preview",
			summary:    "Fetch link-preview metadata (Open Graph) for an external URL",
			pathParams: []any{controllers.LinkPreviewQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.LinkPreviewResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusBadGateway, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// prPreviewOperations declares the chat's pull request preview. Must stay 1:1
// with the routes PRPreviewController.Register mounts (enforced by the parity
// test).
func prPreviewOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/pr-preview", id: "getPRPreview", tag: "link-preview",
			summary:    "Read the state and summary of a GitHub pull request a chat links to",
			pathParams: []any{controllers.PRPreviewQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.PRPreviewResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusBadGateway, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// endpointsOperations declares the phone's endpoint refresh. Not under
// /api/v1/mobile, which lanControlBlock 404s on the only listener a phone can
// reach.
func endpointsOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/endpoints", id: "getEndpoints", tag: "identity",
			summary: "List the ways this daemon can currently be reached",
			resps: []respUnit{
				{http.StatusOK, controllers.EndpointsResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

func hostUpdateOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/remote-host/update", id: "getRemoteHostUpdate", tag: "identity",
			summary: "Report this host's version and the state of its last self-hosted update",
			resps: []respUnit{
				{http.StatusOK, controllers.RemoteHostUpdateResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/remote-host/update", id: "startRemoteHostUpdate", tag: "identity",
			summary: "Install the newest release of this self-hosted host's channel and restart it",
			reqBody: controllers.RemoteHostUpdateRequest{}, optionalReqBody: true,
			resps: []respUnit{
				{http.StatusAccepted, controllers.RemoteHostUpdateResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/remote-host/update/check", id: "checkRemoteHostUpdate", tag: "identity",
			summary: "Ask a host that runs the desktop app which version it installs next",
			resps: []respUnit{
				{http.StatusOK, controllers.RemoteHostUpdateCheckResponse{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// telemetryIdentityOperations declares the phone's telemetry identity sync.
// Authenticated and outside /api/v1/mobile for the same reason as endpoints.
func telemetryIdentityOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/telemetry/identity", id: "getTelemetryIdentity", tag: "identity",
			summary: "Report the desktop telemetry identity and opt-out so a paired phone can adopt it",
			resps: []respUnit{
				{http.StatusOK, controllers.TelemetryIdentityResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// identityOperations declares the unauthenticated host-identity probe. It is
// the one route the Connect Mobile LAN listener serves without the connection
// password, so the phone can confirm which machine answered before presenting
// a credential. See docs/adr/0003-unauthenticated-identity-probe.md.
func identityOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/identity", id: "getIdentity", tag: "identity",
			summary: "Identify the daemon so a client can confirm which machine answered",
			resps: []respUnit{
				{http.StatusOK, controllers.IdentityResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

func reportOperations() []operation {
	return []operation{{
		method: http.MethodGet, path: "/api/v1/reports", id: "listReports", tag: "reports",
		summary:    "List persisted project reports without changing delivery state",
		pathParams: []any{controllers.ListReportsQuery{}},
		resps: []respUnit{
			{http.StatusOK, controllers.ListReportsResponse{}},
			{http.StatusBadRequest, envelope.APIError{}},
			{http.StatusInternalServerError, envelope.APIError{}},
			{http.StatusNotImplemented, envelope.APIError{}},
		},
	}, {
		method: http.MethodPost, path: "/api/v1/reports", id: "createReport", tag: "reports",
		summary: "Persist a worker report for later orchestrator delivery",
		reqBody: controllers.CreateReportRequest{},
		resps: []respUnit{
			{http.StatusCreated, controllers.CreateReportResponse{}},
			{http.StatusBadRequest, envelope.APIError{}},
			{http.StatusNotFound, envelope.APIError{}},
			{http.StatusInternalServerError, envelope.APIError{}},
			{http.StatusNotImplemented, envelope.APIError{}},
		},
	}}
}

func sessionFolderOperations() []operation {
	return []operation{{
		method: http.MethodGet, path: "/api/v1/session-folders", id: "listSessionFolders", tag: "projects",
		summary:    "List the folders that group sessions in a project's list",
		pathParams: []any{controllers.ListSessionFoldersQuery{}},
		resps: []respUnit{
			{http.StatusOK, controllers.ListSessionFoldersResponse{}},
			{http.StatusNotFound, envelope.APIError{}},
			{http.StatusInternalServerError, envelope.APIError{}},
			{http.StatusNotImplemented, envelope.APIError{}},
		},
	}, {
		method: http.MethodPost, path: "/api/v1/projects/{id}/session-folders", id: "createSessionFolder", tag: "projects",
		summary:    "Create a session folder, or file sessions in the one that has the name",
		pathParams: []any{controllers.ProjectIDParam{}},
		reqBody:    controllers.CreateSessionFolderRequest{},
		resps: []respUnit{
			{http.StatusOK, controllers.CreateSessionFolderResponse{}},
			{http.StatusBadRequest, envelope.APIError{}},
			{http.StatusForbidden, envelope.APIError{}},
			{http.StatusNotFound, envelope.APIError{}},
			{http.StatusInternalServerError, envelope.APIError{}},
			{http.StatusNotImplemented, envelope.APIError{}},
		},
	}, {
		method: http.MethodPost, path: "/api/v1/projects/{id}/session-folders/assign", id: "assignSessionFolder", tag: "projects",
		summary:    "Move sessions into a folder, or out of any folder",
		pathParams: []any{controllers.ProjectIDParam{}},
		reqBody:    controllers.AssignSessionFolderRequest{},
		resps: []respUnit{
			{http.StatusNoContent, nil},
			{http.StatusBadRequest, envelope.APIError{}},
			{http.StatusForbidden, envelope.APIError{}},
			{http.StatusNotFound, envelope.APIError{}},
			{http.StatusInternalServerError, envelope.APIError{}},
			{http.StatusNotImplemented, envelope.APIError{}},
		},
	}, {
		method: http.MethodPatch, path: "/api/v1/projects/{id}/session-folders/{folderId}", id: "renameSessionFolder", tag: "projects",
		summary:    "Rename a session folder",
		pathParams: []any{controllers.ProjectIDParam{}, controllers.SessionFolderIDParam{}},
		reqBody:    controllers.RenameSessionFolderRequest{},
		resps: []respUnit{
			{http.StatusOK, controllers.SessionFolderEnvelope{}},
			{http.StatusBadRequest, envelope.APIError{}},
			{http.StatusForbidden, envelope.APIError{}},
			{http.StatusNotFound, envelope.APIError{}},
			{http.StatusConflict, envelope.APIError{}},
			{http.StatusInternalServerError, envelope.APIError{}},
			{http.StatusNotImplemented, envelope.APIError{}},
		},
	}, {
		method: http.MethodDelete, path: "/api/v1/projects/{id}/session-folders/{folderId}", id: "deleteSessionFolder", tag: "projects",
		summary:    "Delete a session folder; its sessions stay",
		pathParams: []any{controllers.ProjectIDParam{}, controllers.SessionFolderIDParam{}},
		resps: []respUnit{
			{http.StatusNoContent, nil},
			{http.StatusForbidden, envelope.APIError{}},
			{http.StatusNotFound, envelope.APIError{}},
			{http.StatusInternalServerError, envelope.APIError{}},
			{http.StatusNotImplemented, envelope.APIError{}},
		},
	}}
}

func routineOperations() []operation {
	return []operation{{
		method: http.MethodGet, path: "/api/v1/projects/{id}/routines", id: "listProjectRoutines", tag: "projects",
		summary:    "List a project's orchestrator routines with their next and last runs (V2)",
		pathParams: []any{controllers.ProjectIDParam{}},
		resps: []respUnit{
			{http.StatusOK, controllers.ListRoutinesResponse{}},
			{http.StatusNotFound, envelope.APIError{}},
			{http.StatusInternalServerError, envelope.APIError{}},
			{http.StatusNotImplemented, envelope.APIError{}},
		},
	}, {
		method: http.MethodPost, path: "/api/v1/projects/{id}/routines/{routineId}/pause", id: "setProjectRoutinePaused", tag: "projects",
		summary:    "Pause or resume one of a project's orchestrator routines (V2)",
		pathParams: []any{controllers.ProjectIDParam{}, controllers.RoutineIDParam{}},
		reqBody:    controllers.SetRoutinePausedRequest{},
		resps: []respUnit{
			{http.StatusOK, controllers.SetRoutinePausedResponse{}},
			{http.StatusBadRequest, envelope.APIError{}},
			{http.StatusNotFound, envelope.APIError{}},
			{http.StatusConflict, envelope.APIError{}},
			{http.StatusInternalServerError, envelope.APIError{}},
			{http.StatusNotImplemented, envelope.APIError{}},
		},
	}}
}

func slackSendOperations() []operation {
	return []operation{{
		method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/slack-messages", id: "sendSlackMessage", tag: "sessions",
		summary:    "Send a message in Slack as the orchestrator's bot, when its user asked for it (V2)",
		pathParams: []any{controllers.SessionIDParam{}},
		reqBody:    controllers.SendSlackMessageRequest{},
		resps: []respUnit{
			{http.StatusOK, controllers.SendSlackMessageResponse{}},
			{http.StatusBadRequest, envelope.APIError{}},
			{http.StatusForbidden, envelope.APIError{}},
			{http.StatusNotFound, envelope.APIError{}},
			{http.StatusConflict, envelope.APIError{}},
			{http.StatusInternalServerError, envelope.APIError{}},
			{http.StatusNotImplemented, envelope.APIError{}},
			{http.StatusServiceUnavailable, envelope.APIError{}},
		},
	}}
}

func followUpOperations() []operation {
	errs := []respUnit{
		{http.StatusBadRequest, envelope.APIError{}},
		{http.StatusNotFound, envelope.APIError{}},
		{http.StatusInternalServerError, envelope.APIError{}},
		{http.StatusNotImplemented, envelope.APIError{}},
	}
	return []operation{{
		method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/follow-ups", id: "listFollowUps", tag: "reports",
		summary:    "List the follow-ups of an orchestrator's project (V2)",
		pathParams: []any{controllers.SessionIDParam{}, controllers.ListFollowUpsQuery{}},
		resps:      append([]respUnit{{http.StatusOK, controllers.ListFollowUpsResponse{}}}, errs...),
	}, {
		method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/follow-ups", id: "createFollowUp", tag: "reports",
		summary:    "Set a timer or worker watch that wakes the orchestrator (V2)",
		pathParams: []any{controllers.SessionIDParam{}},
		reqBody:    controllers.CreateFollowUpRequest{},
		resps:      append([]respUnit{{http.StatusCreated, controllers.FollowUpResponse{}}}, errs...),
	}, {
		method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/follow-ups/{followUpId}/cancel", id: "cancelFollowUp", tag: "reports",
		summary:    "Cancel an open follow-up (V2)",
		pathParams: []any{controllers.SessionIDParam{}, controllers.FollowUpIDParam{}},
		resps:      append([]respUnit{{http.StatusOK, controllers.FollowUpResponse{}}, {http.StatusConflict, envelope.APIError{}}}, errs...),
	}, {
		method: http.MethodGet, path: "/api/v1/projects/{id}/follow-ups", id: "listProjectFollowUps", tag: "projects",
		summary:    "List a project's open orchestrator follow-ups and those that fired into its chat in the last 30 days, without the orchestrator's own (V2)",
		pathParams: []any{controllers.ProjectIDParam{}},
		resps:      append([]respUnit{{http.StatusOK, controllers.ListFollowUpsResponse{}}}, errs...),
	}, {
		method: http.MethodGet, path: "/api/v1/projects/{id}/needs-you", id: "listProjectNeedsYou", tag: "projects",
		summary:    "List what waits for the user in an orchestrator's project, without what they already answered in its chat",
		pathParams: []any{controllers.ProjectIDParam{}},
		resps:      append([]respUnit{{http.StatusOK, controllers.ListNeedsYouResponse{}}}, errs...),
	}, {
		method: http.MethodPost, path: "/api/v1/projects/{id}/follow-ups/{followUpId}/cancel", id: "cancelProjectFollowUp", tag: "projects",
		summary:    "Cancel one of a project's open orchestrator follow-ups for the user (V2)",
		pathParams: []any{controllers.ProjectIDParam{}, controllers.FollowUpIDParam{}},
		resps:      append([]respUnit{{http.StatusOK, controllers.FollowUpResponse{}}, {http.StatusConflict, envelope.APIError{}}}, errs...),
	}}
}

// systemOperations declares the startup requirements gate the desktop loading
// screen polls before showing the board, plus the real-install operations for
// the fixed system/install target allowlist.
func systemOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/system/requirements", id: "getSystemRequirements", tag: "system",
			summary: "Check local machine readiness (git, agent harness, gh)",
			resps: []respUnit{
				{http.StatusOK, controllers.SystemRequirementsResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/system/github-auth", id: "getGitHubAuthRequirement", tag: "system",
			summary: "Check advisory GitHub CLI authentication without blocking startup",
			resps: []respUnit{
				{http.StatusOK, controllers.GitHubAuthRequirementResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/system/github-auth/terminal", id: "openGitHubAuthTerminal", tag: "system",
			summary: "Open a trusted terminal running the GitHub CLI login flow",
			resps: []respUnit{
				{http.StatusCreated, controllers.ShellTerminalEnvelope{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/system/install/{target}", id: "startSystemInstall", tag: "system",
			summary:    "Start (or return the already-running) install job for a fixed system target",
			pathParams: []any{controllers.InstallTargetParam{}},
			resps: []respUnit{
				{http.StatusAccepted, controllers.StartInstallResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/system/install/{target}", id: "getSystemInstallStatus", tag: "system",
			summary:    "Get the current or last known install job status for a system target",
			pathParams: []any{controllers.InstallTargetParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.InstallStatusResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// computerUseOperations declares the Cua Driver integration: the status and
// actions Settings shows, and the tool calls a chat session's `ao mcp` server
// makes. Every image a call produces is saved to a file; responses carry
// paths, never base64.
func computerUseOperations() []operation {
	statusResps := []respUnit{
		{http.StatusOK, controllers.ComputerUseStatusResponse{}},
		{http.StatusConflict, envelope.APIError{}},
		{http.StatusInternalServerError, envelope.APIError{}},
		{http.StatusNotImplemented, envelope.APIError{}},
		{http.StatusServiceUnavailable, envelope.APIError{}},
	}
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/computer-use/status", id: "getComputerUseStatus", tag: "computer-use",
			summary:    "Report whether Cua Driver is installed, its version and update, its background service, and macOS permissions",
			pathParams: []any{controllers.ComputerUseStatusQuery{}},
			resps:      statusResps,
		},
		{
			method: http.MethodPost, path: "/api/v1/computer-use/daemon/start", id: "startComputerUseDaemon", tag: "computer-use",
			summary: "Start Cua Driver's background service and wait briefly for it to answer",
			resps:   statusResps,
		},
		{
			method: http.MethodPost, path: "/api/v1/computer-use/permissions/grant", id: "grantComputerUsePermissions", tag: "computer-use",
			summary: "Ask macOS for Cua Driver's Accessibility and Screen Recording permissions; progress shows in status",
			resps: []respUnit{
				{http.StatusAccepted, controllers.ComputerUseStatusResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/computer-use/doctor", id: "getComputerUseDoctor", tag: "computer-use",
			summary: "Run Cua Driver's environment report",
			resps: []respUnit{
				{http.StatusOK, controllers.ComputerUseDoctorResponse{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/computer-use/agent-tools", id: "listComputerUseAgentTools", tag: "computer-use",
			summary: "List the Cua Driver tools AO offers agents as MCP tools, with their input schemas",
			resps: []respUnit{
				{http.StatusOK, controllers.ComputerUseAgentToolsResponse{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/computer-use/call", id: "callComputerUseTool", tag: "computer-use",
			summary: "Run one Cua Driver tool, here or on the computer computer use runs on; screenshots are saved to files and returned as paths",
			reqBody: controllers.ComputerUseCallRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ComputerUseCallResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/computer-use/sessions/{sessionId}/timeline", id: "getComputerUseTimeline", tag: "computer-use",
			summary:    "List an AO session's computer-use calls, oldest first, with the screenshots each one saved",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ComputerUseTimelineResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/computer-use/sessions/{sessionId}/target", id: "getComputerUseSessionTarget", tag: "computer-use",
			summary:    "Report where an AO session's computer-use calls run",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ComputerUseSessionTargetResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/computer-use/sessions/{sessionId}/screenshots/{name}", id: "getComputerUseScreenshot", tag: "computer-use",
			summary:    "Read one screenshot an AO session's computer-use call saved",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ComputerUseScreenshotParam{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "application/octet-stream"},
		},
		{
			method: http.MethodGet, path: "/api/v1/computer-use/remote", id: "getComputerUseRemote", tag: "computer-use",
			summary: "Read whether other computers may use this one and which computer this one's agents run computer use on",
			resps:   remoteResps(),
		},
		{
			method: http.MethodPut, path: "/api/v1/computer-use/remote/devices/{deviceId}", id: "setComputerUseRemoteDevice", tag: "computer-use",
			summary:    "Let one paired computer's agents use this computer's screen, or stop",
			pathParams: []any{controllers.ComputerUseRemoteDevicePath{}},
			reqBody:    controllers.UpdateComputerUseRemoteDeviceRequest{},
			resps:      remoteResps(http.StatusBadRequest, http.StatusNotFound, http.StatusConflict),
		},
		{
			method: http.MethodDelete, path: "/api/v1/computer-use/remote/target", id: "clearComputerUseRemoteTarget", tag: "computer-use",
			summary: "Run this computer's agents' computer use on this computer again",
			resps:   remoteResps(),
		},
		{
			method: http.MethodPatch, path: "/api/v1/computer-use/remote/target", id: "updateComputerUseRemoteTarget", tag: "computer-use",
			summary: "Give the stored target a saved host's new address and credential",
			reqBody: controllers.UpdateComputerUseRemoteTargetRequest{},
			resps:   remoteResps(http.StatusBadRequest),
		},
	}
}

func remoteResps(extra ...int) []respUnit {
	resps := []respUnit{{http.StatusOK, controllers.ComputerUseRemoteSettings{}}}
	for _, status := range extra {
		resps = append(resps, respUnit{status, envelope.APIError{}})
	}
	return append(resps,
		respUnit{http.StatusInternalServerError, envelope.APIError{}},
		respUnit{http.StatusNotImplemented, envelope.APIError{}},
	)
}

// remoteComputerUseOperations declares the routes agents on the user's other
// computers call. They are the only computer-use routes the authenticated
// remote-host listener serves, and they refuse calls until the user lets other
// computers use this one. Screenshots travel inline, since the caller cannot
// read this computer's files.
func remoteComputerUseOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/remote-computer-use/status", id: "getRemoteComputerUseOffer", tag: "computer-use",
			summary: "Report whether agents on other computers can use this computer now",
			resps: []respUnit{
				{http.StatusOK, controllers.RemoteComputerUseOfferResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/remote-computer-use/agent-tools", id: "listRemoteComputerUseAgentTools", tag: "computer-use",
			summary:    "List the computer-use tools agents on other computers paired as devices get here",
			pathParams: []any{controllers.RemoteComputerUseToolsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ComputerUseAgentToolsResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/remote-computer-use/call", id: "callRemoteComputerUseTool", tag: "computer-use",
			summary: "Run one Cua Driver tool for an agent on another computer paired as a device; screenshots come back inline",
			reqBody: controllers.RemoteComputerUseCallRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.RemoteComputerUseCallResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusTooManyRequests, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/computer-use/lent/tools", id: "listLentComputerUseAgentTools", tag: "computer-use",
			summary: "List the computer-use tools this desktop offers to the computers it lends its screen to",
			resps: []respUnit{
				{http.StatusOK, controllers.ComputerUseAgentToolsResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/computer-use/lent/call", id: "callLentComputerUseTool", tag: "computer-use",
			summary:    "Run one Cua Driver tool for an agent on a computer this desktop lends its screen to; screenshots come back inline",
			pathParams: []any{lentComputerUseQuery{}},
			reqBody:    controllers.RemoteComputerUseCallRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.RemoteComputerUseCallResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusTooManyRequests, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
	}
}

func paneOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/panes", id: "getSessionPanes", tag: "sessions",
			summary:    "Read the split-pane layout the desktop window shows for a session",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}},
			resps: []respUnit{
				{http.StatusOK, controllers.PaneLayoutResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/panes/input", id: "typeIntoSessionPane", tag: "sessions",
			summary:    "Type into, or interrupt, one of the session's own terminal tabs",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}},
			reqBody:    controllers.PaneInputRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/panes/output", id: "readSessionPaneOutput", tag: "sessions",
			summary:    "Read what one of the session's own terminal tabs shows",
			pathParams: []any{controllers.SessionIDParam{}, controllers.PaneOutputQuery{}, controllers.BrowserCapabilityHeader{}},
			resps: []respUnit{
				{http.StatusOK, controllers.PaneOutputResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/panes", id: "commandSessionPanes", tag: "sessions",
			summary:    "Ask the desktop window to split, unsplit or focus a session's tabs",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}},
			reqBody:    controllers.PaneCommandRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.PaneLayoutResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
				{http.StatusGatewayTimeout, envelope.APIError{}},
			},
		},
	}
}

// cloudSuggestionOperations serve `ao cloud advise` and `ao cloud suggest`
// to agents and the matching state and request routes to the desktop app.
// They sit under /api/v1/desktop, which the mobile LAN listener never serves.
func cloudSuggestionOperations() []operation {
	agentErrors := []respUnit{
		{http.StatusBadRequest, envelope.APIError{}},
		{http.StatusForbidden, envelope.APIError{}},
		{http.StatusNotFound, envelope.APIError{}},
		{http.StatusConflict, envelope.APIError{}},
		{http.StatusInternalServerError, envelope.APIError{}},
		{http.StatusNotImplemented, envelope.APIError{}},
	}
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/desktop/cloud-suggestions/sessions/{sessionId}/advice", id: "getCloudSuggestionAdvice", tag: "sessions",
			summary:    "Whether moving this session's work to Orchestrator Cloud would help, from the desktop app's latest view of this computer",
			pathParams: []any{controllers.SessionIDParam{}, controllers.CloudAdviceQuery{}, controllers.BrowserCapabilityHeader{}},
			resps:      append([]respUnit{{http.StatusOK, controllers.CloudAdviceResponse{}}}, agentErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/desktop/cloud-suggestions/sessions/{sessionId}/requests", id: "requestCloudSuggestion", tag: "sessions",
			summary:    "Ask the desktop app to suggest Orchestrator Cloud; it still applies every gate and cap",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}},
			reqBody:    controllers.CloudSuggestionRequest{},
			resps:      append([]respUnit{{http.StatusAccepted, controllers.CloudSuggestionSubmitResponse{}}}, agentErrors...),
		},
		{
			method: http.MethodPut, path: "/api/v1/desktop/cloud-suggestions/state", id: "reportCloudSuggestionState", tag: "sessions",
			summary: "Report the desktop app's view of this computer and its suggestion verdicts",
			reqBody: controllers.CloudSuggestionStateRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/desktop/cloud-suggestions/requests", id: "listCloudSuggestionRequests", tag: "sessions",
			summary: "List the cloud suggestion requests waiting for the desktop app",
			resps: []respUnit{
				{http.StatusOK, controllers.CloudSuggestionRequestsResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/desktop/cloud-suggestions/requests/{requestId}/outcome", id: "resolveCloudSuggestionRequest", tag: "sessions",
			summary:    "Record what became of a cloud suggestion request",
			pathParams: []any{controllers.CloudSuggestionRequestIDParam{}},
			reqBody:    controllers.CloudSuggestionOutcomeRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.CloudSuggestionRequestView{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

func storageOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/storage", id: "getStorage", tag: "storage",
			summary: "List what simulators, emulators, session packages and saved app builds take on this computer's disk",
			resps:   []respUnit{{http.StatusOK, controllers.StorageResponse{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/storage/delete", id: "deleteStorageItem", tag: "storage",
			summary: "Delete one simulator, emulator, saved app build, or session's installed packages and app builds",
			reqBody: controllers.StorageDeleteRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
	}
}

func deviceOperations() []operation {
	sessionErrors := []respUnit{
		{http.StatusBadRequest, envelope.APIError{}},
		{http.StatusForbidden, envelope.APIError{}},
		{http.StatusNotFound, envelope.APIError{}},
		{http.StatusConflict, envelope.APIError{}},
		{http.StatusServiceUnavailable, envelope.APIError{}},
		{http.StatusNotImplemented, envelope.APIError{}},
	}
	withOK := func(ok any) []respUnit { return append([]respUnit{{http.StatusOK, ok}}, sessionErrors...) }
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/devices", id: "getDeviceStatus", tag: "devices",
			summary:    "Report device support: opt-in, platform availability, simulators and emulators, and leases",
			pathParams: []any{controllers.DeviceStatusQuery{}},
			resps:      []respUnit{{http.StatusOK, controllers.DeviceStatusResponse{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/devices/setup", id: "setupDevices", tag: "devices",
			summary: "Turn device support on: install the pinned device tools and start the device hub",
			resps:   []respUnit{{http.StatusAccepted, controllers.DeviceStatusResponse{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/devices/wireless-pairings", id: "startDeviceWirelessPairing", tag: "devices",
			summary: "Make a QR code an Android phone scans to pair over Wireless debugging, and pair with the phone that scans it",
			resps:   []respUnit{{http.StatusCreated, controllers.WirelessPairingResponse{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/devices/wireless-pairings/{pairingId}", id: "getDeviceWirelessPairing", tag: "devices",
			summary:    "Report how pairing a phone over Wireless debugging is going",
			pathParams: []any{controllers.WirelessPairingIDParam{}},
			resps:      []respUnit{{http.StatusOK, controllers.WirelessPairingResponse{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodDelete, path: "/api/v1/devices/wireless-pairings/{pairingId}", id: "cancelDeviceWirelessPairing", tag: "devices",
			summary:    "Stop waiting for a phone to scan a pairing code",
			pathParams: []any{controllers.WirelessPairingIDParam{}},
			resps:      []respUnit{{http.StatusNoContent, nil}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/device", id: "getSessionDevice", tag: "devices",
			summary:    "Get the devices a session holds (one per platform at most)",
			pathParams: []any{controllers.SessionIDParam{}, controllers.DevicePlatformQuery{}},
			resps:      withOK(controllers.SessionDeviceResponse{}),
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/device/open", id: "openSessionDevice", tag: "devices",
			summary:         "Pick, boot and lease a simulator or emulator to a session",
			pathParams:      []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}},
			reqBody:         controllers.OpenSessionDeviceRequest{},
			optionalReqBody: true,
			resps:           withOK(controllers.SessionDeviceResponse{}),
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/device/install", id: "installSessionDeviceApp", tag: "devices",
			summary:    "Install a built app on the session's device",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}},
			reqBody:    controllers.InstallSessionDeviceRequest{},
			resps:      withOK(controllers.SessionDeviceResponse{}),
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/device/launch", id: "launchSessionDeviceApp", tag: "devices",
			summary:    "Launch an installed app on the session's device",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}},
			reqBody:    controllers.LaunchSessionDeviceRequest{},
			resps:      withOK(controllers.SessionDeviceResponse{}),
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/device/close", id: "closeSessionDevice", tag: "devices",
			summary:         "Release the session's device, optionally shutting it down",
			pathParams:      []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}},
			reqBody:         controllers.CloseSessionDeviceRequest{},
			optionalReqBody: true,
			resps:           withOK(controllers.SessionDeviceResponse{}),
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/device/button", id: "pressSessionDeviceButton", tag: "devices",
			summary:    "Press a hardware button on the session's device through the provider, where the stream socket cannot",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}},
			reqBody:    controllers.PressSessionDeviceButtonRequest{},
			resps:      withOK(controllers.SessionDeviceResponse{}),
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/device/quality", id: "setSessionDeviceQuality", tag: "devices",
			summary:    "Set how much the session's device stream costs the link: high, balanced or low (resets when the lease ends)",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}},
			reqBody:    controllers.SetSessionDeviceQualityRequest{},
			resps:      withOK(controllers.SessionDeviceResponse{}),
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/device/screenshot", id: "getSessionDeviceScreenshot", tag: "devices",
			summary:      "Capture the session's device screen as a PNG",
			pathParams:   []any{controllers.SessionIDParam{}, controllers.DevicePlatformQuery{}},
			resps:        withOK(""),
			contentTypes: map[int]string{http.StatusOK: "image/png"},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/device/hub/*", id: "getSessionDeviceHub", tag: "devices",
			summary:      "Proxy the leased device's stream, input socket and screenshots from the device hub",
			pathParams:   []any{controllers.SessionIDParam{}, controllers.DevicePlatformQuery{}},
			resps:        []respUnit{{http.StatusOK, ""}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusBadGateway, ""}},
			contentTypes: map[int]string{http.StatusBadGateway: "text/plain"},
		},
	}
}

func browserOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/browser/status", id: "getBrowserStatus", tag: "browser",
			summary:    "Check whether the desktop browser runtime is connected for a session",
			pathParams: []any{controllers.BrowserStatusQuery{}, controllers.BrowserCapabilityHeader{}},
			resps: []respUnit{
				{http.StatusOK, controllers.BrowserStatusResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/browser/chrome", id: "getBrowserChrome", tag: "browser",
			summary: "Report Chrome mode: native host registration, extension bundle, and connection",
			resps: []respUnit{
				{http.StatusOK, controllers.BrowserChromeStatusResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/browser/chrome", id: "setupBrowserChrome", tag: "browser",
			summary: "Enable Chrome mode: install the AO extension bundle and register AO's native host with Chrome",
			resps: []respUnit{
				{http.StatusOK, controllers.BrowserChromeStatusResponse{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/browser/chrome", id: "removeBrowserChrome", tag: "browser",
			summary: "Disable Chrome mode: unregister AO's native host and remove the installed extension bundle",
			resps: []respUnit{
				{http.StatusOK, controllers.BrowserChromeStatusResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/browser/remote-commands", id: "executeRemoteBrowserCommand", tag: "browser",
			summary:    "Run an agent-browser command on this host's self-hosted agent browser",
			pathParams: []any{controllers.BrowserCapabilityHeader{}},
			reqBody:    controllers.BrowserRemoteCommandRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.BrowserRemoteCommandResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusRequestTimeout, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/browser/commands", id: "executeBrowserCommand", tag: "browser",
			summary:    "Execute a target-scoped command in a session's desktop browser",
			pathParams: []any{controllers.BrowserCapabilityHeader{}},
			reqBody:    controllers.BrowserCommandRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.BrowserCommandResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusRequestTimeout, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
				{http.StatusGatewayTimeout, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

type lentComputerUseQuery struct {
	HostID string `query:"hostId" description:"The computer whose agent made the call."`
}

type terminalShellCheckQuery struct {
	Path string `query:"path" description:"Custom shell: an absolute path, a ~/ path, or a command on PATH."`
}

type dictationStreamQuery struct {
	Language *string `query:"language,omitempty" description:"Force the recognizer's language, a BCP-47 tag such as de or pt-BR. Omit to use the saved shared preference when the engine supports it; send an empty value to leave detection automatic."`
}

type renderSourceQuery struct {
	Source *string `query:"source,omitempty" enum:"1" description:"Set to 1 to read the page as the agent wrote it: the stored bytes as text/plain, without the theme bootstrap."`
}

type conversationSnapshotQuery struct {
	BeforeSequence *int64 `query:"beforeSequence,omitempty" minimum:"1" description:"Read items older than this conversation sequence. Omit for the newest page."`
	Limit          *int64 `query:"limit,omitempty" minimum:"1" maximum:"500" description:"Maximum messages to return; tool activity between them comes along without counting. Defaults to 200."`
}

type sessionConversationSnapshotQuery struct {
	BeforeSequence *int64  `query:"beforeSequence,omitempty" minimum:"1" description:"Read items older than this conversation sequence. Omit for the newest page."`
	Limit          *int64  `query:"limit,omitempty" minimum:"1" maximum:"500" description:"Maximum messages to return; tool activity between them comes along without counting. Defaults to 200."`
	AfterSequence  *int64  `query:"afterSequence,omitempty" minimum:"1" description:"Read only items newer than this conversation sequence. The response echoes afterSequence when it applied the floor. Omit for a whole page."`
	OutputLimit    *int64  `query:"outputLimit,omitempty" minimum:"64" maximum:"65536" description:"Keep at most this many bytes of each command output: its head and tail. A cut output carries outputBytes, the full size. Omit for whole outputs."`
	SettledThrough *int64  `query:"settledThrough,omitempty" minimum:"1" description:"With afterSequence: the client already holds every row after afterSequence up to this sequence, settled. When settledDigest matches the daemon's copies of those rows, they are left out and the response echoes settledThrough."`
	SettledDigest  *string `query:"settledDigest,omitempty" description:"Fingerprint of the client's rows after afterSequence up to settledThrough, written count-hash: how many there are, and the 64-bit FNV-1a hash, as 16 lowercase hex digits, of id:sequence:revision; for each, in sequence order."`
}

func usageOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/usage/report", id: "getUsageReport", tag: "usage",
			summary:    "Read token and estimated cost usage over a window, by day or hour, for the usage page",
			pathParams: []any{controllers.UsageReportQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.UsageReportResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/usage/report/cloud", id: "getUsageCloudReport", tag: "usage",
			summary: "Price and bucket Cloud usage read from the control plane like local usage, for the usage page",
			reqBody: controllers.UsageCloudReportRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.UsageReportResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/usage/limit-history", id: "setUsageLimitHistory", tag: "usage",
			summary: "Turn keeping limit readings, and reading limits in the background, on or off",
			reqBody: controllers.UsageLimitHistoryRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.UsageLimitHistoryResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/usage/prices", id: "getUsagePrices", tag: "usage",
			summary: "Read the user's model prices and the catalog models a model can price as",
			resps: []respUnit{
				{http.StatusOK, controllers.UsagePricesResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/usage/prices", id: "setUsagePrices", tag: "usage",
			summary: "Replace the user's model prices and reprice the usage they change",
			reqBody: controllers.UsagePricesRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.UsagePricesResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/usage/limit-windows", id: "getUsageLimitWindows", tag: "usage",
			summary:    "Read each login's five-hour and weekly windows from the limit readings AO took",
			pathParams: []any{controllers.UsageLimitWindowsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.UsageLimitWindowsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/usage/sessions", id: "listCompactSessionUsage", tag: "usage",
			summary:    "List compact token and estimated cost usage for session cards",
			pathParams: []any{controllers.ListUsageSessionsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListCompactSessionUsageResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/usage/sessions/memory", id: "listSessionMemory", tag: "usage",
			summary:    "List resident memory of each live session's runtime process tree",
			pathParams: []any{controllers.ListUsageSessionsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListSessionMemoryResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/usage/memory/pressure", id: "getMemoryPressure", tag: "usage",
			summary: "Read the machine's memory-pressure verdict without sampling any process",
			resps: []respUnit{
				{http.StatusOK, controllers.MemoryPressureResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// shellTerminalOperations describes the standalone shell terminal surface:
// shells the user opens by hand, with no agent session behind them.
func shellTerminalOperations() []operation {
	return []operation{
		{method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/label", id: "renameSessionSideChat", tag: "conversations", pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}}, reqBody: controllers.SideLabelRequest{}, resps: []respUnit{{http.StatusNoContent, nil}, {http.StatusConflict, envelope.APIError{}}}},
		{method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}/cancel", id: "cancelSessionSideQuestion", tag: "conversations", pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}, controllers.ConversationTurnIDParam{}}, resps: []respUnit{{http.StatusNoContent, nil}, {http.StatusConflict, envelope.APIError{}}}},
		{
			method: http.MethodGet, path: "/api/v1/settings", id: "getSettings", tag: "settings",
			summary: "Read the daemon-owned user preferences",
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/harness-defaults/{agent}", id: "updateHarnessDefault", tag: "settings",
			summary:    "Choose one harness's offered models and default model",
			pathParams: []any{controllers.AgentIDParam{}},
			reqBody:    controllers.UpdateHarnessDefaultRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/settings/standalone-default", id: "updateStandaloneDefault", tag: "settings",
			summary: "Choose the default agent and model for sessions without a project",
			reqBody: controllers.UpdateStandaloneDefaultRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/session-interface", id: "updateSessionInterface", tag: "settings",
			summary: "Choose the default interface for new sessions",
			reqBody: controllers.UpdateSessionInterfaceRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/chat-hibernation", id: "updateChatHibernation", tag: "settings",
			summary: "Turn idle Chat hibernation on or off for this machine",
			reqBody: controllers.UpdateChatHibernationRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/background-ci", id: "updateBackgroundCI", tag: "settings",
			summary: "Turn Background CI on or off for this machine",
			reqBody: controllers.UpdateBackgroundCIRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/settings/claude-in-chrome", id: "getClaudeInChrome", tag: "settings",
			summary: "Read Claude in Chrome: the choice, what it gives a chat, Claude's sign-in, restart progress and project overrides",
			resps: []respUnit{
				{http.StatusOK, controllers.ClaudeInChromeStatusResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/claude-in-chrome", id: "updateClaudeInChrome", tag: "settings",
			summary: "Choose Claude in Chrome for Claude Code: follow Claude's setting, on, or off",
			reqBody: controllers.UpdateClaudeInChromeRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/skill-sharing", id: "updateSkillSharing", tag: "settings",
			summary: "Turn sharing the user's skills with every agent on or off",
			reqBody: controllers.UpdateSkillSharingRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/browser-scripts", id: "updateBrowserScripts", tag: "settings",
			summary: "Turn agents' browser scripts on or off",
			reqBody: controllers.UpdateBrowserScriptsRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/orchestrator-mode", id: "updateOrchestratorMode", tag: "settings",
			summary: "Switch the app between Orchestrator V1 (projects) and V2 (bots)",
			reqBody: controllers.UpdateOrchestratorModeRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/settings/cloud-skills/local", id: "listLocalSkills", tag: "settings",
			summary: "List the user's own skills on this computer as AO Cloud would store them, and this computer's id",
			resps: []respUnit{
				{http.StatusOK, controllers.LocalSkillsResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/settings/cloud-skills/local/{folder}/bundle", id: "getLocalSkillBundle", tag: "settings",
			summary:    "Pack one of the user's own skills as a gzipped tar for AO Cloud, leaving out files that look like secrets",
			pathParams: []any{controllers.LocalSkillFolderParam{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "application/gzip"},
		},
		{
			method: http.MethodPost, path: "/api/v1/settings/cloud-skills/pack", id: "packChosenSkill", tag: "settings",
			summary: "Pack a skill folder or .zip the person picked as a gzipped tar for AO Cloud, with the same rules as their own skills",
			reqBody: controllers.PackSkillRequest{},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "application/gzip"},
		},
		{
			method: http.MethodGet, path: "/api/v1/received-skills/{device}", id: "listReceivedSkills", tag: "settings",
			summary:    "List the skills one of the user's other computers shares with this one",
			pathParams: []any{controllers.ReceivedSkillsDeviceParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ReceivedSkillsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/received-skills/{device}", id: "deleteReceivedSkills", tag: "settings",
			summary:    "Remove every skill one of the user's other computers shared with this one",
			pathParams: []any{controllers.ReceivedSkillsDeviceParam{}},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			// The body is the skill's gzipped tar, as the local bundle route packs it.
			method: http.MethodPut, path: "/api/v1/received-skills/{device}/{folder}", id: "putReceivedSkill", tag: "settings",
			summary:    "Store one skill from another of the user's computers, sent as a gzipped tar in the body",
			rawReqBody: "application/gzip",
			pathParams: []any{controllers.ReceivedSkillParam{}, controllers.ReceivedSkillHashParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ReceivedSkillResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusRequestEntityTooLarge, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/received-skills/{device}/{folder}", id: "deleteReceivedSkill", tag: "settings",
			summary:    "Remove one skill another of the user's computers shared with this one",
			pathParams: []any{controllers.ReceivedSkillParam{}},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/notifications-revamp", id: "updateNotificationsRevamp", tag: "settings",
			summary: "Mirror the app's Notifications revamp switch",
			reqBody: controllers.UpdateNotificationsRevampRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		}, {
			method: http.MethodPatch, path: "/api/v1/settings/orchestrator-notifications", id: "updateOrchestratorNotifications", tag: "settings",
			summary: "Choose which V2 orchestrator messages notify the user",
			reqBody: controllers.UpdateOrchestratorNotificationsRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/version-refresh", id: "updateVersionRefresh", tag: "settings",
			summary: "Choose whether idle open sessions move to newly installed harness releases",
			reqBody: controllers.UpdateVersionRefreshRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/session-retention", id: "updateSessionRetention", tag: "settings",
			summary: "Choose how long archived sessions are kept before they are deleted",
			reqBody: controllers.UpdateSessionRetentionRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/account-handoff", id: "updateAccountHandoff", tag: "settings",
			summary: "Choose whether a usage-limited Chat session moves to another account and retries its prompt",
			reqBody: controllers.UpdateAccountHandoffRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/local-only", id: "updateLocalOnly", tag: "settings",
			summary: "Save whether the daemon keeps its own traffic off the internet from its next start",
			reqBody: controllers.UpdateLocalOnlyRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/archive-on-merge", id: "updateArchiveOnMerge", tag: "settings",
			summary: "Choose whether worker sessions are archived once all their pull requests merge",
			reqBody: controllers.UpdateArchiveOnMergeRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/commit-attribution", id: "updateCommitAttribution", tag: "settings",
			summary: "Choose whether new sessions credit Orchestrator on their commits and PRs (beta)",
			reqBody: controllers.UpdateCommitAttributionRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		}, {
			method: http.MethodPatch, path: "/api/v1/settings/more-artifacts", id: "updateMoreArtifacts", tag: "settings",
			summary: "Switch the More Artifacts preview, which edits slides in the artifact viewer",
			reqBody: controllers.UpdateMoreArtifactsRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/settings/computer-use", id: "updateComputerUse", tag: "settings",
			summary: "Choose whether new chat sessions get tools to drive desktop apps through Cua Driver",
			reqBody: controllers.UpdateComputerUseRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SettingsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/background-tasks", id: "listBackgroundTasks", tag: "conversations",
			summary:    "List native background work for attached session controllers",
			pathParams: []any{controllers.ListUsageSessionsQuery{}},
			resps:      []respUnit{{http.StatusOK, controllers.ListBackgroundTasksResponse{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/task", id: "getTaskStatus", tag: "conversations",
			summary:    "Read whether a Chat session's task, its workers and their reports are done",
			pathParams: []any{controllers.SessionIDParam{}, controllers.TaskStatusQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.TaskStatusResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusBadGateway, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/background-tasks", id: "getBackgroundTasks", tag: "conversations",
			summary:    "Inspect native background work without waking the session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps:      []respUnit{{http.StatusOK, controllers.BackgroundTasksResponse{}}, {http.StatusNotFound, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/background-tasks/{taskId}/stop", id: "stopBackgroundTask", tag: "conversations",
			summary:    "Stop one native background task without waking the session",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BackgroundTaskIDParam{}},
			resps:      []respUnit{{http.StatusNoContent, nil}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/background-tasks/{taskId}/output", id: "getBackgroundTaskOutput", tag: "conversations",
			summary:    "Read one background task's recent output without waking the session",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BackgroundTaskIDParam{}},
			resps:      []respUnit{{http.StatusOK, controllers.BackgroundTaskOutputResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/chat-view", id: "setSessionChatView", tag: "conversations",
			summary:    "Keep a viewed chat awake or release its view lease",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetChatViewRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/conversation", id: "getSessionConversation", tag: "conversations",
			summary:    "Read a chat session's durable conversation",
			pathParams: []any{controllers.SessionIDParam{}, sessionConversationSnapshotQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationSnapshotResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/conversation/output", id: "getSessionConversationOutput", tag: "conversations",
			summary:    "Read the whole output of one activity a page cut to its head and tail",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationOutputQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationOutputResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/prompt-suggestion", id: "suggestSessionConversationPrompt", tag: "conversations",
			summary:    "Suggest the next human message after a completed chat turn",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ConversationPromptSuggestionRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationPromptSuggestionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusTooManyRequests, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/messages", id: "sendSessionConversationMessage", tag: "conversations",
			summary:    "Send a message to a chat session's agent",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SendConversationMessageRequest{},
			resps: []respUnit{
				{http.StatusAccepted, controllers.SendConversationMessageResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/cloud-bot-mentions", id: "listCloudBotMentions", tag: "conversations",
			summary: "List messages to orchestrators in Cloud that still wait for an answer",
			resps: []respUnit{
				{http.StatusOK, controllers.ListCloudBotMentionsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/cloud-bot-mentions", id: "recordCloudBotMention", tag: "conversations",
			summary: "Record what became of a message sent to an orchestrator in Cloud",
			reqBody: controllers.RecordCloudBotMentionRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/provider-switch", id: "switchSessionProvider", tag: "conversations",
			summary:    "Switch an idle Chat session to another provider",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ProviderSwitchRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ProviderSwitchResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/fresh-session", id: "startFreshSession", tag: "conversations",
			summary:    "Start a fresh provider session and deliver its first message",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ProviderSwitchRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ProviderSwitchResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/history", id: "getSessionHistory", tag: "conversations",
			summary:    "Read a session's turns, newest first, across Chat and Terminal",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SessionHistoryQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionHistoryResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/edit", id: "editSessionConversationMessage", tag: "conversations",
			summary:    "Branch before and replace an earlier human prompt",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationTurnIDParam{}},
			reqBody:    controllers.EditConversationMessageRequest{},
			resps: []respUnit{
				{http.StatusAccepted, controllers.EditConversationMessageResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/branches/{branchId}/activate", id: "activateSessionConversationBranch", tag: "conversations",
			summary:    "Resume a durable conversation branch without sending",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationBranchIDParam{}},
			resps: []respUnit{
				{http.StatusAccepted, controllers.ActivateConversationBranchResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/side-chats", id: "createSessionConversationSideChat", tag: "conversations",
			summary:    "Open an independent launch-scoped side chat",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.CreateConversationSideChatRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.CreateConversationSideChatResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/conversation/side-chats", id: "listSessionSideChats", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}},
			resps:      []respUnit{{http.StatusOK, controllers.SideChatListResponse{}}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}", id: "getSessionSideChat", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}, controllers.SideChatPageQuery{}},
			resps:      []respUnit{{http.StatusOK, controllers.SideChatSnapshotResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}", id: "deleteSessionSideChat", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}},
			resps:      []respUnit{{http.StatusNoContent, nil}, {http.StatusNotFound, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/messages", id: "sendSessionSideChatQuestion", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}}, reqBody: controllers.SendSideQuestionRequest{},
			resps: []respUnit{{http.StatusAccepted, controllers.SideQuestionResponse{}}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}", id: "editSessionQueuedSideQuestion", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}, controllers.ConversationTurnIDParam{}}, reqBody: controllers.SendSideQuestionRequest{},
			resps: []respUnit{{http.StatusNoContent, nil}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}/retry", id: "retrySessionSideQuestion", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}, controllers.ConversationTurnIDParam{}},
			resps:      []respUnit{{http.StatusAccepted, nil}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/interrupt", id: "interruptSessionSideQuestion", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}},
			resps:      []respUnit{{http.StatusNoContent, nil}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/recover", id: "recoverSessionSideChat", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}},
			resps:      []respUnit{{http.StatusAccepted, nil}, {http.StatusConflict, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/compact", id: "compactSessionSideChat", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}},
			resps: []respUnit{{http.StatusAccepted, controllers.CompactConversationResponse{}},
				{http.StatusConflict, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/events", id: "streamSessionSideChat", tag: "conversations",
			pathParams:   []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}},
			resps:        []respUnit{{http.StatusOK, nil}, {http.StatusNotFound, envelope.APIError{}}},
			contentTypes: map[int]string{http.StatusOK: "text/event-stream"},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/approvals/{requestId}/resolve", id: "resolveSessionSideChatApproval", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}, controllers.ConversationRequestIDParam{}},
			reqBody:    controllers.ResolveConversationApprovalRequest{},
			resps:      []respUnit{{http.StatusNoContent, nil}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/inputs/{requestId}/resolve", id: "resolveSessionSideChatInput", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}, controllers.ConversationRequestIDParam{}},
			reqBody:    controllers.ResolveConversationInputRequest{},
			resps:      []respUnit{{http.StatusNoContent, nil}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/settings", id: "updateSessionSideChatSettings", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}}, reqBody: controllers.SideSettingsRequest{},
			resps: []respUnit{{http.StatusNoContent, nil}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/draft", id: "getSessionSideChatDraft", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}},
			resps:      []respUnit{{http.StatusOK, controllers.SideDraftResponse{}}, {http.StatusNotFound, envelope.APIError{}}},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/draft", id: "putSessionSideChatDraft", tag: "conversations",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SideChatIDParam{}}, reqBody: controllers.SideDraftRequest{},
			resps: []respUnit{{http.StatusNoContent, nil}, {http.StatusNotFound, envelope.APIError{}}},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/{sessionId}/conversation/composer-draft", id: "putSessionComposerDraft", tag: "conversations",
			summary:    "Report whether a chat composer holds unsent text",
			pathParams: []any{controllers.SessionIDParam{}}, reqBody: controllers.ComposerDraftRequest{},
			resps: []respUnit{{http.StatusNoContent, nil}, {http.StatusNotFound, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/side-chats/launch/claim", id: "claimSideChatLaunch", tag: "conversations",
			reqBody: controllers.SideChatLaunchClaimRequest{},
			resps:   []respUnit{{http.StatusNoContent, nil}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/side-chats/launch/state", id: "exportSideChatLaunch", tag: "conversations",
			resps: []respUnit{{http.StatusOK, controllers.SideChatLaunchState{}}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/side-chats/launch/state", id: "recoverSideChatLaunch", tag: "conversations",
			reqBody: controllers.SideChatLaunchState{},
			resps:   []respUnit{{http.StatusNoContent, nil}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/side-chats/launch/retire", id: "retireSideChatLaunch", tag: "conversations",
			reqBody: controllers.SideChatLaunchClaimRequest{},
			resps:   []respUnit{{http.StatusNoContent, nil}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/approvals/{requestId}/resolve", id: "resolveSessionConversationApproval", tag: "conversations",
			summary:    "Answer a pending approval in a chat session",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationRequestIDParam{}},
			reqBody:    controllers.ResolveConversationApprovalRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/inputs/{requestId}/resolve", id: "resolveSessionConversationInput", tag: "conversations",
			summary:    "Answer a structured input request in a chat session",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationRequestIDParam{}},
			reqBody:    controllers.ResolveConversationInputRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/questions", id: "askSessionConversationQuestions", tag: "conversations",
			summary:    "Ask the user questions in a chat session's question card and wait for the answers",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.AskConversationQuestionsRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.AskConversationQuestionsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/quick-replies", id: "suggestSessionConversationReplies", tag: "conversations",
			summary:    "Offer one-click replies under the message of the turn an orchestrator is running, without waiting for the user",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SuggestConversationRepliesRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/objective-suggestion", id: "suggestOrchestratorObjective", tag: "conversations",
			summary:    "Ask the user, in an orchestrator's chat, whether to make a suggested objective its own",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SuggestObjectiveRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/compact", id: "compactSessionConversation", tag: "conversations",
			summary:    "Summarize earlier history to reclaim context in a chat session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusAccepted, controllers.CompactConversationResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/mcp/enabled", id: "setSessionConversationMcpServerEnabled", tag: "conversations",
			summary:    "Turn one of the agent's own tool servers on or off for this session's project",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetConversationMCPServerEnabledRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/mcp/sign-in", id: "signInSessionConversationMcpServer", tag: "conversations",
			summary:    "Start the agent's own sign-in for one of its tool servers",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ConversationMCPSignInRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationMCPSignInResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/mcp/sign-in/finish", id: "finishSessionConversationMcpSignIn", tag: "conversations",
			summary:    "Finish that sign-in from the address of the page the browser opened",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.FinishConversationMCPSignInRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/mcp/reload", id: "reloadSessionConversationMcpServers", tag: "conversations",
			summary:    "Restart the tool servers a chat session can reach",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ReloadConversationMCPServersResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/conversation/models", id: "listSessionConversationModels", tag: "conversations",
			summary:    "List the models the provider offers for a chat session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationModelsResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/conversation/config-options", id: "listSessionConversationConfigOptions", tag: "conversations",
			summary:    "List the live session controls the provider advertises",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationConfigOptionsResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}/conversation/config-options/{configId}", id: "setSessionConversationConfigOption", tag: "conversations",
			summary:    "Choose one provider-advertised session configuration value",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationConfigIDParam{}},
			reqBody:    controllers.SetConversationConfigOptionRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationConfigOptionsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/conversations/{conversationId}/find", id: "findConversation", tag: "conversations",
			summary:    "Find literal occurrences in the active conversation branch",
			pathParams: []any{controllers.ConversationFindParam{}, controllers.ConversationFindQuery{}},
			resps:      []respUnit{{http.StatusOK, controllers.ConversationFindResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/conversations/{conversationId}/find-window", id: "findConversationWindow", tag: "conversations",
			summary:    "Load a read-only transcript page around a find result",
			pathParams: []any{controllers.ConversationFindParam{}, controllers.ConversationFindWindowQuery{}},
			resps:      []respUnit{{http.StatusOK, controllers.ConversationSnapshotResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/conversations/search", id: "searchConversations", tag: "conversations",
			summary:    "Search visible chat messages across conversations",
			pathParams: []any{controllers.ConversationSearchQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationSearchResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/conversation/goal", id: "getSessionConversationGoal", tag: "conversations",
			summary:    "Read a chat session's long-running goal",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationGoalResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/goal", id: "startSessionConversationGoal", tag: "conversations",
			summary:    "Give a chat session a new active goal the agent works toward by itself",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.StartConversationGoalRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationGoalResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}/conversation/goal", id: "setSessionConversationGoalStatus", tag: "conversations",
			summary:    "Pause or resume a chat session's goal",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetConversationGoalStatusRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationGoalResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/conversation/goal", id: "clearSessionConversationGoal", tag: "conversations",
			summary:    "Remove a chat session's goal",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationGoalResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/conversation/skills", id: "listSessionConversationSkills", tag: "conversations",
			summary:    "List the named skills the provider offers for a chat session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationSkillsResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}/conversation/settings", id: "setSessionConversationTurnSettings", tag: "conversations",
			summary:    "Choose the model, reasoning effort and approval mode for the next turn",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ConversationTurnSettingsPayload{},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationTurnSettingsPayload{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/switch-and-continue", id: "switchAndContinueSessionConversation", tag: "conversations",
			summary:    "Switch model, settings, or agent mid-turn and continue the interrupted task",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SwitchAndContinueConversationRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SwitchAndContinueConversationResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/stop-turn", id: "stopSessionTurn", tag: "sessions",
			summary:    "Stop an active turn without ending the session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/subagent-result", id: "getSubagentResult", tag: "sessions",
			summary:    "Read a subagent's result",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SubagentResultQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SubagentResultResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/interrupt", id: "interruptSessionConversationTurn", tag: "conversations",
			summary:    "Cancel the in-flight turn in a chat session",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.InterruptConversationRequest{}, optionalReqBody: true,
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/reviews/{reviewId}/conversation/models", id: "listReviewerConversationModels", tag: "conversations",
			summary: "List the models offered for a Chat reviewer", pathParams: []any{controllers.ReviewIDParam{}},
			resps: []respUnit{{http.StatusOK, controllers.ConversationModelsResponse{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPatch, path: "/api/v1/reviews/{reviewId}/conversation/settings", id: "setReviewerConversationSettings", tag: "conversations",
			summary: "Select model and effort for the reviewer's next Chat turn", pathParams: []any{controllers.ReviewIDParam{}}, reqBody: controllers.ConversationTurnSettingsPayload{},
			resps: []respUnit{{http.StatusOK, controllers.ConversationTurnSettingsPayload{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/reviews/{reviewId}/conversation", id: "getReviewerConversation", tag: "conversations",
			summary: "Read a reviewer's durable Chat conversation", pathParams: []any{controllers.ReviewIDParam{}, conversationSnapshotQuery{}},
			resps: []respUnit{{http.StatusOK, controllers.ConversationSnapshotResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/reviews/{reviewId}/conversation/messages", id: "sendReviewerConversationMessage", tag: "conversations",
			summary: "Send a message to a Chat reviewer", pathParams: []any{controllers.ReviewIDParam{}}, reqBody: controllers.SendConversationMessageRequest{},
			resps: []respUnit{{http.StatusAccepted, controllers.SendConversationMessageResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/reviews/{reviewId}/conversation/approvals/{requestId}/resolve", id: "resolveReviewerConversationApproval", tag: "conversations",
			summary: "Answer a pending approval in a reviewer conversation", pathParams: []any{controllers.ReviewIDParam{}, controllers.ConversationRequestIDParam{}}, reqBody: controllers.ResolveConversationApprovalRequest{},
			resps: []respUnit{{http.StatusNoContent, nil}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/reviews/{reviewId}/conversation/inputs/{requestId}/resolve", id: "resolveReviewerConversationInput", tag: "conversations",
			summary: "Answer a structured reviewer input request", pathParams: []any{controllers.ReviewIDParam{}, controllers.ConversationRequestIDParam{}}, reqBody: controllers.ResolveConversationInputRequest{},
			resps: []respUnit{{http.StatusNoContent, nil}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/reviews/{reviewId}/conversation/interrupt", id: "interruptReviewerConversationTurn", tag: "conversations",
			summary: "Cancel the in-flight reviewer turn", pathParams: []any{controllers.ReviewIDParam{}},
			resps: []respUnit{{http.StatusNoContent, nil}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/steer", id: "steerSessionConversationTurn", tag: "conversations",
			summary:    "Send guidance into the in-flight turn of a chat session",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SteerConversationRequest{},
			resps: []respUnit{
				{http.StatusAccepted, controllers.SteerConversationResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/renders", id: "publishSessionRender", tag: "conversations",
			summary:    "Show an agent's self-contained HTML page inline in its chat thread",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.PublishRenderRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.PublishRenderResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/renders/check", id: "checkSessionRender", tag: "conversations",
			summary:    "Screenshot an agent's HTML page in the desktop app before it is published",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.RenderCheckRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.RenderCheckResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/renders/{renderId}", id: "getSessionRender", tag: "conversations",
			summary:    "Serve a published render as a sandboxed HTML document",
			pathParams: []any{controllers.SessionIDParam{}, controllers.RenderIDParam{}, renderSourceQuery{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/html"},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/renders/{renderId}/artifact", id: "saveSessionRenderArtifact", tag: "conversations",
			summary:    "Keep a published render as a session artifact",
			pathParams: []any{controllers.SessionIDParam{}, controllers.RenderIDParam{}},
			reqBody:    controllers.SaveRenderArtifactRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.SaveRenderArtifactResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/media", id: "publishSessionMedia", tag: "conversations",
			summary:    "Post an agent's photo or video inline in its chat thread",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.PublishMediaRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.PublishMediaResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/media/{mediaId}", id: "getSessionMedia", tag: "conversations",
			summary:    "Serve a posted photo or video with HTTP Range support",
			pathParams: []any{controllers.SessionIDParam{}, controllers.MediaIDParam{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusPartialContent, ""},
				{http.StatusNotModified, nil},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusRequestedRangeNotSatisfiable, ""},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{
				http.StatusOK:                           "application/octet-stream",
				http.StatusPartialContent:               "application/octet-stream",
				http.StatusRequestedRangeNotSatisfiable: "text/plain",
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/media/{mediaId}/artifact", id: "saveSessionMediaArtifact", tag: "conversations",
			summary:    "Keep a posted photo or video as a session artifact",
			pathParams: []any{controllers.SessionIDParam{}, controllers.MediaIDParam{}},
			reqBody:    controllers.SaveMediaArtifactRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.SaveMediaArtifactResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/steer-or-send", id: "steerOrSendSessionConversationTurn", tag: "conversations",
			summary:    "Steer the active turn or send a new turn when idle",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SteerConversationRequest{},
			resps: []respUnit{
				{http.StatusAccepted, controllers.SteerOrSendConversationResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/steer", id: "promoteQueuedSessionConversationTurn", tag: "conversations",
			summary:    "Promote a queued message into the in-flight turn",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationTurnIDParam{}},
			resps: []respUnit{
				{http.StatusAccepted, controllers.PromoteQueuedTurnResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/cancel", id: "cancelQueuedSessionConversationTurn", tag: "conversations",
			summary:    "Remove one queued message without stopping the running turn",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationTurnIDParam{}},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/queue/edit", id: "editQueuedSessionConversationTurn", tag: "conversations",
			summary:    "Rewrite one queued message before it dispatches",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationTurnIDParam{}},
			reqBody:    controllers.EditQueuedConversationMessageRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/queue/reorder", id: "reorderQueuedSessionConversationTurns", tag: "conversations",
			summary:    "Rewrite the durable queue order for undispatched turns",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ReorderQueuedConversationTurnsRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/rollback", id: "previewSessionConversationRollback", tag: "conversations",
			summary:    "List the worktree files rolling back to a turn would restore",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationTurnIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.RollbackPreviewResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/rollback", id: "rollbackSessionConversation", tag: "conversations",
			summary:         "Discard a turn and everything after it from the agent's memory, optionally restoring its files",
			pathParams:      []any{controllers.SessionIDParam{}, controllers.ConversationTurnIDParam{}},
			reqBody:         controllers.RollbackConversationRequest{},
			optionalReqBody: true,
			resps: []respUnit{
				{http.StatusOK, controllers.RollbackConversationResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/auto-resume", id: "setSessionConversationTurnAutoResume", tag: "conversations",
			summary: "Schedule or cancel a usage-limited turn retry", pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationTurnIDParam{}}, reqBody: controllers.SetTurnAutoResumeRequest{},
			resps: []respUnit{{http.StatusNoContent, nil}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/retry", id: "retrySessionConversationTurn", tag: "conversations",
			summary:    "Re-dispatch a failed turn's durable prompt as a new turn",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ConversationTurnIDParam{}},
			resps: []respUnit{
				{http.StatusAccepted, controllers.RetryTurnResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/usage-limit/resume", id: "resumeSessionUsageLimit", tag: "conversations",
			summary:    "Run the request the chat's usage limit stopped again, ahead of its queue",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ResumeUsageLimitRequest{}, optionalReqBody: true,
			resps: []respUnit{
				{http.StatusAccepted, controllers.RetryTurnResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/{sessionId}/conversation/title", id: "setSessionConversationTitle", tag: "conversations",
			summary:    "Name the provider's conversation thread",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetConversationTitleRequest{},
			resps: []respUnit{
				{http.StatusAccepted, controllers.SetConversationTitleResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/shell-terminals", id: "listShellTerminals", tag: "shellTerminals",
			summary: "List the standalone shell terminals owned by the current app run",
			resps: []respUnit{
				{http.StatusOK, controllers.ListShellTerminalsResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/shell-terminals", id: "openShellTerminal", tag: "shellTerminals",
			summary: "Open a standalone shell terminal",
			reqBody: controllers.OpenShellTerminalRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.ShellTerminalEnvelope{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/shell-terminals/{handleId}", id: "renameShellTerminal", tag: "shellTerminals",
			summary:    "Rename a standalone shell terminal tab",
			pathParams: []any{controllers.ShellTerminalHandleIDParam{}},
			reqBody:    controllers.UpdateShellTerminalRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ShellTerminalEnvelope{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/shell-terminals/{handleId}/reopen", id: "reopenShellTerminal", tag: "shellTerminals",
			summary:    "Replace an ended shell terminal with a fresh shell in the same tab",
			pathParams: []any{controllers.ShellTerminalHandleIDParam{}},
			reqBody:    controllers.ReopenShellTerminalRequest{}, optionalReqBody: true,
			resps: []respUnit{
				{http.StatusOK, controllers.ShellTerminalEnvelope{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/terminal-shells", id: "listTerminalShells", tag: "shellTerminals",
			summary: "List the shells installed on this machine for new terminals",
			resps: []respUnit{
				{http.StatusOK, controllers.TerminalShellsResponse{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/terminal-shells/check", id: "checkTerminalShell", tag: "shellTerminals",
			summary:    "Check that a custom shell path is an executable",
			pathParams: []any{terminalShellCheckQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.TerminalShellCheckResponse{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/shell-terminals/{handleId}", id: "closeShellTerminal", tag: "shellTerminals",
			summary:    "Close a standalone shell terminal and destroy its PTY",
			pathParams: []any{controllers.ShellTerminalHandleIDParam{}},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

func connectorOperations() []operation {
	failures := func(extra ...int) []respUnit {
		if !slices.Contains(extra, http.StatusConflict) {
			extra = append(extra, http.StatusConflict)
		}
		out := make([]respUnit, 0, len(extra)+2)
		for _, status := range extra {
			out = append(out, respUnit{status, envelope.APIError{}})
		}
		return append(out, respUnit{http.StatusInternalServerError, envelope.APIError{}}, respUnit{http.StatusNotImplemented, envelope.APIError{}})
	}
	one := []any{controllers.ConnectorIDParam{}}
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/connectors", id: "listConnectors", tag: "connectors",
			summary: "List the connectors in name order",
			resps:   append([]respUnit{{http.StatusOK, controllers.ListConnectorsResponse{}}}, failures()...),
		},
		{
			method: http.MethodPost, path: "/api/v1/connectors", id: "createConnector", tag: "connectors",
			summary: "Add a connector",
			reqBody: controllers.ConnectorRequest{},
			resps: append([]respUnit{{http.StatusCreated, controllers.ConnectorEnvelope{}}},
				failures(http.StatusBadRequest, http.StatusForbidden, http.StatusConflict, http.StatusRequestEntityTooLarge)...),
		},
		{
			method: http.MethodGet, path: "/api/v1/connectors/import", id: "listConnectorImportCandidates", tag: "connectors",
			summary: "List the tool servers found in the configuration of Claude Code, Codex and Cursor, without their values",
			resps:   append([]respUnit{{http.StatusOK, controllers.ListConnectorImportCandidatesResponse{}}}, failures()...),
		},
		{
			method: http.MethodPost, path: "/api/v1/connectors/import", id: "importConnectors", tag: "connectors",
			summary: "Add the chosen found servers as connectors",
			reqBody: controllers.ImportConnectorsRequest{},
			resps: append([]respUnit{{http.StatusCreated, controllers.ListConnectorsResponse{}}},
				failures(http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusRequestEntityTooLarge)...),
		},
		{
			method: http.MethodPost, path: "/api/v1/connectors/proposals", id: "proposeConnector", tag: "connectors",
			summary: "Record a connector that a session's agent asks the user to add; nothing is added",
			reqBody: controllers.ConnectorProposalRequest{},
			resps: append([]respUnit{{http.StatusCreated, controllers.ConnectorProposalEnvelope{}}},
				failures(http.StatusBadRequest, http.StatusNotFound, http.StatusConflict, http.StatusRequestEntityTooLarge)...),
		},
		{
			method: http.MethodGet, path: "/api/v1/connectors/proposals/{proposalId}", id: "getConnectorProposal", tag: "connectors",
			summary: "Get a proposal and its state", pathParams: []any{controllers.ConnectorProposalIDParam{}},
			resps: append([]respUnit{{http.StatusOK, controllers.ConnectorProposalEnvelope{}}}, failures(http.StatusNotFound)...),
		},
		{
			method: http.MethodPost, path: "/api/v1/connectors/proposals/{proposalId}/approve", id: "approveConnectorProposal", tag: "connectors",
			summary: "Add the proposed connector with the values the user typed", pathParams: []any{controllers.ConnectorProposalIDParam{}},
			reqBody: controllers.ApproveConnectorProposalRequest{},
			resps: append([]respUnit{{http.StatusOK, controllers.ApproveConnectorProposalResponse{}}},
				failures(http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusRequestEntityTooLarge)...),
		},
		{
			method: http.MethodPost, path: "/api/v1/connectors/proposals/{proposalId}/decline", id: "declineConnectorProposal", tag: "connectors",
			summary: "Decline a proposal", pathParams: []any{controllers.ConnectorProposalIDParam{}},
			resps: append([]respUnit{{http.StatusOK, controllers.ConnectorProposalEnvelope{}}}, failures(http.StatusNotFound)...),
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/connectors/proposals", id: "listSessionConnectorProposals", tag: "connectors",
			summary: "List the proposals of a session that wait for an answer", pathParams: []any{controllers.SessionIDParam{}},
			resps: append([]respUnit{{http.StatusOK, controllers.ListConnectorProposalsResponse{}}}, failures()...),
		},
		{
			method: http.MethodGet, path: "/api/v1/connectors/{connectorId}", id: "getConnector", tag: "connectors",
			summary: "Get a connector by ID or key", pathParams: one,
			resps: append([]respUnit{{http.StatusOK, controllers.ConnectorEnvelope{}}}, failures(http.StatusNotFound)...),
		},
		{
			method: http.MethodPatch, path: "/api/v1/connectors/{connectorId}", id: "updateConnector", tag: "connectors",
			summary: "Change a connector: without transport only the named fields, with transport the whole definition", pathParams: one,
			reqBody: controllers.ConnectorRequest{},
			resps: append([]respUnit{{http.StatusOK, controllers.ConnectorEnvelope{}}},
				failures(http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusRequestEntityTooLarge)...),
		},
		{
			method: http.MethodDelete, path: "/api/v1/connectors/{connectorId}", id: "deleteConnector", tag: "connectors",
			summary: "Remove a connector and its stored values", pathParams: one,
			resps: append([]respUnit{{http.StatusNoContent, nil}}, failures(http.StatusNotFound)...),
		},
		{
			method: http.MethodPost, path: "/api/v1/connectors/{connectorId}/test", id: "testConnector", tag: "connectors",
			summary: "Connect to the server, list its tools and save the result as the status", pathParams: one,
			resps: append([]respUnit{{http.StatusOK, controllers.ConnectorEnvelope{}}}, failures(http.StatusForbidden, http.StatusNotFound)...),
		},
		{
			method: http.MethodPost, path: "/api/v1/connectors/{connectorId}/connect", id: "startConnectorSignIn", tag: "connectors",
			summary: "Start a sign-in and return the page to open", pathParams: one,
			resps: append([]respUnit{{http.StatusOK, controllers.ConnectorSignInResponse{}}},
				failures(http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusServiceUnavailable)...),
		},
		{
			method: http.MethodPost, path: "/api/v1/connectors/{connectorId}/connect/finish", id: "finishConnectorSignIn", tag: "connectors",
			summary: "Complete a sign-in from the address the browser opened on another device", pathParams: one,
			reqBody: controllers.FinishConnectorSignInRequest{},
			resps: append([]respUnit{{http.StatusOK, controllers.ConnectorEnvelope{}}},
				failures(http.StatusBadRequest, http.StatusNotFound, http.StatusRequestEntityTooLarge, http.StatusServiceUnavailable)...),
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/connectors", id: "listSessionConnectors", tag: "connectors",
			summary: "List the connectors a session got when it started, with its tool call counts", pathParams: []any{controllers.SessionIDParam{}},
			resps: append([]respUnit{{http.StatusOK, controllers.ListSessionConnectorsResponse{}}}, failures()...),
		},
		{
			method: http.MethodPost, path: "/api/v1/connectors/{connectorId}/disconnect", id: "signOutConnector", tag: "connectors",
			summary: "Forget the sign-in tokens of a connector", pathParams: one,
			resps: append([]respUnit{{http.StatusOK, controllers.ConnectorEnvelope{}}}, failures(http.StatusNotFound)...),
		},
	}
}

func agentOperations() []operation {
	// codexPluginErrors are the failures every Codex plugin route can answer.
	codexPluginErrors := []respUnit{
		{http.StatusBadRequest, envelope.APIError{}},
		{http.StatusConflict, envelope.APIError{}},
		{http.StatusServiceUnavailable, envelope.APIError{}},
		{http.StatusNotImplemented, envelope.APIError{}},
	}
	agentMCPErrors := []respUnit{
		{http.StatusBadRequest, envelope.APIError{}},
		{http.StatusNotFound, envelope.APIError{}},
		{http.StatusConflict, envelope.APIError{}},
		{http.StatusUnprocessableEntity, envelope.APIError{}},
		{http.StatusInternalServerError, envelope.APIError{}},
		{http.StatusNotImplemented, envelope.APIError{}},
	}
	return []operation{
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/auth/operations/{operationId}/actions", id: "actOnAgentUILogin", tag: "agents",
			summary:    "Send a fixed action to a recognized native login menu",
			pathParams: []any{controllers.AgentIDParam{}, controllers.AgentUILoginIDParam{}},
			reqBody:    controllers.AgentLoginActionRequest{},
			resps:      []respUnit{{http.StatusOK, agentauth.LoginSnapshot{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/auth/operations/{operationId}/code", id: "submitAgentUILoginCode", tag: "agents",
			summary:    "Submit a one-time Claude sign-in code to the existing native login",
			pathParams: []any{controllers.AgentIDParam{}, controllers.AgentUILoginIDParam{}},
			reqBody:    controllers.SubmitAgentUILoginCodeRequest{},
			resps:      []respUnit{{http.StatusAccepted, agentauth.LoginSnapshot{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/auth/operations", id: "startAgentUILogin", tag: "agents",
			summary:    "Start a fixed native login in the background without exposing a terminal",
			pathParams: []any{controllers.AgentIDParam{}},
			reqBody:    controllers.StartAgentUILoginRequest{},
			resps:      []respUnit{{http.StatusAccepted, agentauth.LoginSnapshot{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/{agent}/auth/operations/{operationId}", id: "getAgentUILogin", tag: "agents",
			summary:    "Read recognized login prompts and background process state",
			pathParams: []any{controllers.AgentIDParam{}, controllers.AgentUILoginIDParam{}},
			resps:      []respUnit{{http.StatusOK, agentauth.LoginSnapshot{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodDelete, path: "/api/v1/agents/{agent}/auth/operations/{operationId}", id: "cancelAgentUILogin", tag: "agents",
			summary:    "Cancel a background login and wait for its native process to stop",
			pathParams: []any{controllers.AgentIDParam{}, controllers.AgentUILoginIDParam{}},
			resps:      []respUnit{{http.StatusOK, agentauth.LoginSnapshot{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/auth-plans", id: "listAgentAuthPlans", tag: "agents",
			summary: "Return display-safe native authentication plans for supported agents",
			resps: []respUnit{
				{http.StatusOK, controllers.ListAgentAuthPlansResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/auth/signed-in", id: "recordAgentSignIn", tag: "agents",
			summary:    "Apply a sign-in completed in an agent's own terminal login",
			pathParams: []any{controllers.AgentIDParam{}},
			resps:      []respUnit{{http.StatusOK, controllers.RecordAgentSignInResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/{agent}/auth/providers", id: "listAgentCatalogProviders", tag: "agents",
			summary:    "List the key-only providers in an agent's own provider catalog on this device",
			pathParams: []any{controllers.AgentIDParam{}},
			resps:      []respUnit{{http.StatusOK, controllers.ListCatalogProvidersResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/{agent}/auth/providers/{provider}/models", id: "listAgentCatalogModels", tag: "agents",
			summary:    "List the model IDs an agent's own catalog offers for one provider",
			pathParams: []any{controllers.AgentIDParam{}, controllers.CatalogProviderParam{}},
			resps:      []respUnit{{http.StatusOK, controllers.ListCatalogModelsResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/provider-keys", id: "listProviderKeys", tag: "agents",
			summary: "List reviewed provider keys with display-safe saved state; values are never returned",
			resps:   []respUnit{{http.StatusOK, controllers.ListProviderKeysResponse{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPut, path: "/api/v1/agents/provider-keys/{name}", id: "saveProviderKey", tag: "agents",
			summary:    "Save a provider key for AO sessions and set whether it is published to the OS user environment",
			pathParams: []any{controllers.ProviderKeyNameParam{}},
			reqBody:    controllers.SaveProviderKeyRequest{},
			resps:      []respUnit{{http.StatusOK, agentauth.ProviderKey{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodDelete, path: "/api/v1/agents/provider-keys/{name}", id: "removeProviderKey", tag: "agents",
			summary:    "Remove a provider key from AO and from the OS user environment when AO published it",
			pathParams: []any{controllers.ProviderKeyNameParam{}, controllers.RemoveProviderKeyQuery{}},
			resps:      []respUnit{{http.StatusOK, agentauth.ProviderKey{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/provider-keys/{name}/check", id: "checkProviderKey", tag: "agents",
			summary:    "Ask the provider whether it accepts a key and list the models it offers",
			pathParams: []any{controllers.ProviderKeyNameParam{}},
			reqBody:    controllers.CheckProviderKeyRequest{},
			resps:      []respUnit{{http.StatusOK, agentauth.ProviderKeyCheck{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/chat/unavailable", id: "listUnavailableChatAgents", tag: "conversations",
			summary:    "List which agents cannot run a chat because an adapter they need is not installed",
			pathParams: []any{controllers.UnavailableChatAgentsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.UnavailableChatAgentsResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/chat/permission-modes", id: "listChatPermissionModes", tag: "conversations",
			summary:    "List the permission modes each agent can run a chat in, strictest first",
			pathParams: []any{controllers.UnavailableChatAgentsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ChatPermissionModesResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/chat/prewarm", id: "prewarmChatAgent", tag: "conversations",
			summary:    "Run an agent's Chat readiness check in the background so a later switch to it skips it",
			pathParams: []any{controllers.AgentIDParam{}},
			resps: []respUnit{
				{http.StatusAccepted, controllers.PrewarmChatAgentResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/agents/{agent}/endpoint", id: "setAgentEndpoint", tag: "agents",
			summary:    "Store a custom API base URL and key for one agent",
			pathParams: []any{controllers.AgentIDParam{}},
			reqBody:    harnessendpoint.Input{},
			resps: []respUnit{
				{http.StatusOK, controllers.AgentEndpointResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/agents/{agent}/endpoint", id: "clearAgentEndpoint", tag: "agents",
			summary:    "Remove the custom API endpoint for one agent",
			pathParams: []any{controllers.AgentIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.AgentEndpointResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/codex/plugins", id: "getCodexPlugins", tag: "agents",
			summary: "List Codex's installed plugins and the plugin marketplaces on this computer",
			resps:   append([]respUnit{{http.StatusOK, controllers.CodexPluginsOverviewResponse{}}}, codexPluginErrors...),
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/codex/plugins/search", id: "searchCodexPlugins", tag: "agents",
			summary:    "Search Codex's plugin marketplaces, OpenAI's catalog included",
			pathParams: []any{controllers.CodexPluginSearchQuery{}},
			resps:      append([]respUnit{{http.StatusOK, controllers.CodexPluginSearchResponse{}}}, codexPluginErrors...),
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/codex/plugins/detail", id: "getCodexPluginDetail", tag: "agents",
			summary:    "Read what one Codex plugin brings: skills, tool servers, apps and hooks",
			pathParams: []any{controllers.CodexPluginRefQuery{}},
			resps:      append([]respUnit{{http.StatusOK, controllers.CodexPluginDetailResponse{}}}, codexPluginErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/plugins/install", id: "installCodexPlugin", tag: "agents",
			summary: "Install a Codex plugin through Codex itself",
			reqBody: controllers.CodexPluginRequest{},
			resps:   append([]respUnit{{http.StatusOK, controllers.CodexPluginInstallResponse{}}}, codexPluginErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/plugins/uninstall", id: "uninstallCodexPlugin", tag: "agents",
			summary: "Uninstall a Codex plugin",
			reqBody: controllers.CodexPluginRequest{},
			resps:   append([]respUnit{{http.StatusOK, controllers.CodexPluginOKResponse{}}}, codexPluginErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/marketplaces", id: "addCodexMarketplace", tag: "agents",
			summary: "Add a Codex plugin marketplace from a Git URL, owner/repo or local folder",
			reqBody: controllers.AddCodexMarketplaceRequest{},
			resps:   append([]respUnit{{http.StatusOK, controllers.AddCodexMarketplaceResponse{}}}, codexPluginErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/marketplaces/remove", id: "removeCodexMarketplace", tag: "agents",
			summary: "Remove a Codex plugin marketplace the user added",
			reqBody: controllers.CodexMarketplaceRequest{},
			resps:   append([]respUnit{{http.StatusOK, controllers.CodexPluginOKResponse{}}}, codexPluginErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/marketplaces/upgrade", id: "upgradeCodexMarketplaces", tag: "agents",
			summary: "Refresh one Codex plugin marketplace, or all of them",
			reqBody: controllers.CodexMarketplaceRequest{},
			resps:   append([]respUnit{{http.StatusOK, controllers.UpgradeCodexMarketplacesResponse{}}}, codexPluginErrors...),
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/{agent}/mcp-servers", id: "listAgentMCPServers", tag: "agents",
			summary:    "List the tool servers an agent configures for itself",
			pathParams: []any{controllers.AgentIDParam{}},
			resps:      append([]respUnit{{http.StatusOK, controllers.AgentMCPServersResponse{}}}, agentMCPErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/mcp-servers", id: "addAgentMCPServer", tag: "agents",
			summary:    "Declare a tool server for an agent: a URL or the command that starts it",
			pathParams: []any{controllers.AgentIDParam{}},
			reqBody:    controllers.AddAgentMCPServerRequest{},
			resps:      append([]respUnit{{http.StatusNoContent, nil}}, agentMCPErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/mcp-servers/remove", id: "removeAgentMCPServer", tag: "agents",
			summary:    "Remove a tool server the user declared for an agent",
			pathParams: []any{controllers.AgentIDParam{}},
			reqBody:    controllers.AgentMCPServerRequest{},
			resps:      append([]respUnit{{http.StatusNoContent, nil}}, agentMCPErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/mcp-servers/sign-out", id: "signOutAgentMCPServer", tag: "agents",
			summary:    "Forget the default account's sign-in to an agent's tool server",
			pathParams: []any{controllers.AgentIDParam{}},
			reqBody:    controllers.AgentMCPServerRequest{},
			resps:      append([]respUnit{{http.StatusNoContent, nil}}, agentMCPErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/mcp-servers/enabled", id: "setAgentMCPServerEnabled", tag: "agents",
			summary:    "Turn an agent's tool server on or off for every session",
			pathParams: []any{controllers.AgentIDParam{}},
			reqBody:    controllers.SetAgentMCPServerEnabledRequest{},
			resps:      append([]respUnit{{http.StatusNoContent, nil}}, agentMCPErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/mcp-servers/sign-in", id: "startAgentMCPSignIn", tag: "agents",
			summary:    "Start the agent's own sign-in to a tool server as the default account",
			pathParams: []any{controllers.AgentIDParam{}},
			reqBody:    controllers.AgentMCPServerRequest{},
			resps:      append([]respUnit{{http.StatusOK, agentmcp.SignIn{}}}, agentMCPErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/mcp-servers/sign-ins/{signInId}/finish", id: "finishAgentMCPSignIn", tag: "agents",
			summary:    "Give an open sign-in the page the browser opened after approval",
			pathParams: []any{controllers.AgentMCPSignInIDParam{}},
			reqBody:    controllers.FinishAgentMCPSignInRequest{},
			resps:      append([]respUnit{{http.StatusOK, agentmcp.SignIn{}}}, agentMCPErrors...),
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/{agent}/mcp-servers/sign-ins/{signInId}", id: "getAgentMCPSignIn", tag: "agents",
			summary:    "Report whether an open tool server sign-in still waits for the browser",
			pathParams: []any{controllers.AgentMCPSignInIDParam{}},
			resps:      append([]respUnit{{http.StatusOK, agentmcp.SignIn{}}}, agentMCPErrors...),
		},
		{
			method: http.MethodDelete, path: "/api/v1/agents/{agent}/mcp-servers/sign-ins/{signInId}", id: "cancelAgentMCPSignIn", tag: "agents",
			summary:    "Stop an open tool server sign-in",
			pathParams: []any{controllers.AgentMCPSignInIDParam{}},
			resps:      append([]respUnit{{http.StatusNoContent, nil}}, agentMCPErrors...),
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/auth", id: "startAgentAuth", tag: "agents",
			summary:    "Open the fixed native authentication flow for one agent",
			pathParams: []any{controllers.AgentIDParam{}},
			resps: []respUnit{
				{http.StatusCreated, controllers.StartAgentAuthResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/logout", id: "logoutAgent", tag: "agents",
			summary:    "Open the fixed native logout flow for one agent",
			pathParams: []any{controllers.AgentIDParam{}},
			resps: []respUnit{
				{http.StatusCreated, controllers.StartAgentAuthResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/connect", id: "connectAgent", tag: "agents",
			summary:    "Open the fixed command that connects this computer for one agent",
			pathParams: []any{controllers.AgentIDParam{}},
			resps: []respUnit{
				{http.StatusCreated, controllers.StartAgentAuthResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents", id: "listAgents", tag: "agents",
			summary: "Return cached supported and locally installed agent adapters",
			resps: []respUnit{
				{http.StatusOK, controllers.ListAgentsResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/readiness", id: "getAgentReadiness", tag: "agents",
			summary: "Return cached normalized agent readiness without running native checks",
			resps: []respUnit{
				{http.StatusOK, controllers.AgentReadinessResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/readiness/ensure", id: "ensureAgentReadiness", tag: "agents",
			summary: "Ensure normalized readiness for selected agent adapters",
			reqBody: controllers.EnsureAgentReadinessRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.AgentReadinessResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/codex/accounts", id: "getCodexAccounts", tag: "agents",
			summary: "Return cached AO Codex accounts and active-account state",
			resps:   []respUnit{{http.StatusOK, controllers.CodexAccountsResponse{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/accounts/ensure", id: "ensureCodexAccounts", tag: "agents",
			summary: "Discover Codex accounts and ensure authentication, capacity, and optional usage",
			reqBody: controllers.EnsureCodexAccountsRequest{},
			resps:   []respUnit{{http.StatusOK, controllers.CodexAccountsResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/accounts/{accountId}/reset-credit/consume", id: "consumeCodexAccountResetCredit", tag: "agents",
			summary: "Consume one provider-reported Codex usage-limit reset credit", pathParams: []any{controllers.CodexAccountIDParam{}},
			reqBody: controllers.ConsumeCodexAccountResetCreditRequest{},
			resps:   []respUnit{{http.StatusOK, controllers.CodexAccountsResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/accounts/{accountId}/login-terminal", id: "openCodexAccountReauthenticationTerminal", tag: "agents",
			summary: "Open native Codex sign-in for one retained account", pathParams: []any{controllers.CodexAccountIDParam{}},
			resps: []respUnit{{http.StatusAccepted, controllers.OpenCodexAccountLoginTerminalResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/accounts/{accountId}/logout", id: "logoutCodexAccount", tag: "agents",
			summary: "Log out one retained Codex account", pathParams: []any{controllers.CodexAccountIDParam{}},
			resps: []respUnit{{http.StatusOK, controllers.CodexAccountsResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}},
		},
		{
			method: http.MethodDelete, path: "/api/v1/agents/codex/accounts/{accountId}", id: "deleteCodexAccount", tag: "agents",
			summary: "Delete one inactive signed-out Codex account", pathParams: []any{controllers.CodexAccountIDParam{}},
			resps: []respUnit{{http.StatusOK, controllers.CodexAccountsResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/accounts/login-terminal", id: "openCodexAccountLoginTerminal", tag: "agents",
			summary: "Open an inline native login terminal for a new AO Codex account",
			resps:   []respUnit{{http.StatusAccepted, controllers.OpenCodexAccountLoginTerminalResponse{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/accounts/login-operations/{operationId}/verify", id: "verifyCodexAccountLogin", tag: "agents",
			summary: "Verify one native Codex account login operation", pathParams: []any{controllers.CodexAccountLoginIDParam{}},
			resps: []respUnit{{http.StatusOK, controllers.CodexAccountLoginResponse{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/accounts/login-operations/{operationId}/cancel", id: "cancelCodexAccountLogin", tag: "agents",
			summary: "Cancel one native Codex account login operation", pathParams: []any{controllers.CodexAccountLoginIDParam{}},
			resps: []respUnit{{http.StatusOK, controllers.CodexAccountLoginResponse{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/codex/accounts/events", id: "streamCodexAccounts", tag: "agents",
			summary:      "Stream cached and live Codex account state",
			resps:        []respUnit{{http.StatusOK, controllers.CodexAccountsResponse{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
			contentTypes: map[int]string{http.StatusOK: "text/event-stream"},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/codex/account-switches", id: "startCodexAccountSwitch", tag: "agents",
			summary: "Start a global AO Codex account switch", reqBody: controllers.StartCodexAccountSwitchRequest{},
			resps: []respUnit{{http.StatusAccepted, controllers.CodexAccountSwitchResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/codex/account-switches/{switchId}", id: "getCodexAccountSwitch", tag: "agents",
			summary: "Read one durable Codex account switch", pathParams: []any{controllers.CodexAccountSwitchIDParam{}},
			resps: []respUnit{{http.StatusOK, controllers.CodexAccountSwitchResponse{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/accounts", id: "listAgentAccounts", tag: "agents",
			summary: "List Claude Code, Codex, and Agy accounts with their limits", pathParams: []any{controllers.AgentAccountListQuery{}},
			resps: []respUnit{{http.StatusOK, controllers.AgentAccountsResponse{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/accounts/usage", id: "getAgentAccountUsage", tag: "agents",
			summary: "Sum each account's model usage in AO sessions", pathParams: []any{controllers.AgentAccountUsageQuery{}},
			resps: []respUnit{{http.StatusOK, controllers.AgentAccountUsageResponse{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/accounts/login", id: "startAgentAccountLogin", tag: "agents",
			summary: "Add an account by running the provider's own sign-in, in the background or in a terminal",
			reqBody: controllers.StartAgentAccountLoginRequest{},
			resps:   []respUnit{{http.StatusAccepted, controllers.StartAgentAccountLoginResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/accounts/login/{operationId}/verify", id: "verifyAgentAccountLogin", tag: "agents",
			summary: "Check a sign-in and save the account when it finished", pathParams: []any{controllers.AgentAccountLoginIDParam{}},
			resps: []respUnit{{http.StatusOK, controllers.VerifyAgentAccountLoginResponse{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/accounts/login/{operationId}/cancel", id: "cancelAgentAccountLogin", tag: "agents",
			summary: "Stop a sign-in and remove its unsaved folder", pathParams: []any{controllers.AgentAccountLoginIDParam{}},
			resps: []respUnit{{http.StatusNoContent, nil}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/accounts/api-keys", id: "addAgentAccountAPIKey", tag: "agents",
			summary: "Add an account that runs the provider's CLI with an API key, once the provider accepts the key",
			reqBody: controllers.AddAgentAccountAPIKeyRequest{},
			resps:   []respUnit{{http.StatusOK, controllers.AgentAccountsResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPut, path: "/api/v1/agents/accounts/{accountId}/api-key", id: "replaceAgentAccountAPIKey", tag: "agents",
			summary: "Save a new key for an API key account, once the provider accepts it", pathParams: []any{controllers.AgentAccountIDParam{}},
			reqBody: controllers.ReplaceAgentAccountAPIKeyRequest{},
			resps:   []respUnit{{http.StatusOK, controllers.AgentAccountsResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/accounts/sessions/{sessionId}", id: "getSessionAgentAccounts", tag: "agents",
			summary: "Read the account a session uses per provider", pathParams: []any{controllers.AgentAccountSessionIDParam{}},
			resps: []respUnit{{http.StatusOK, controllers.SessionAgentAccountsResponse{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPut, path: "/api/v1/agents/accounts/sessions/{sessionId}", id: "switchSessionAgentAccount", tag: "agents",
			summary: "Start moving a session to another account through the durable controller handoff", pathParams: []any{controllers.AgentAccountSessionIDParam{}},
			reqBody: controllers.SwitchSessionAgentAccountRequest{},
			resps:   []respUnit{{http.StatusAccepted, controllers.StartSessionInterfaceTransitionResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPut, path: "/api/v1/agents/accounts/sessions/{sessionId}/next", id: "setNextAgentAccount", tag: "agents",
			summary: "Pick the account a session uses once it switches to another agent", pathParams: []any{controllers.AgentAccountSessionIDParam{}},
			reqBody: controllers.SetNextAgentAccountRequest{},
			resps:   []respUnit{{http.StatusOK, controllers.SessionAgentAccountsResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/accounts/{accountId}/login", id: "signInAgentAccountAgain", tag: "agents",
			summary: "Sign a saved account in again, in its own folder", pathParams: []any{controllers.AgentAccountIDParam{}},
			reqBody: controllers.SignInAgentAccountAgainRequest{}, optionalReqBody: true,
			resps: []respUnit{{http.StatusAccepted, controllers.StartAgentAccountLoginResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/accounts/{accountId}/default", id: "setDefaultAgentAccount", tag: "agents",
			summary: "Make an account the default for new sessions of its provider", pathParams: []any{controllers.AgentAccountIDParam{}},
			resps: []respUnit{{http.StatusOK, controllers.AgentAccountsResponse{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/accounts/{accountId}/reset-credit", id: "consumeAgentAccountResetCredit", tag: "agents",
			summary: "Spend one Codex usage-limit reset of an account", pathParams: []any{controllers.AgentAccountIDParam{}},
			reqBody: controllers.ConsumeAgentAccountResetCreditRequest{},
			resps:   []respUnit{{http.StatusOK, controllers.ConsumeAgentAccountResetCreditResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPatch, path: "/api/v1/agents/accounts/{accountId}", id: "updateAgentAccount", tag: "agents",
			summary: "Rename an account and set its color", pathParams: []any{controllers.AgentAccountIDParam{}},
			reqBody: controllers.UpdateAgentAccountRequest{},
			resps:   []respUnit{{http.StatusOK, controllers.AgentAccountResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodDelete, path: "/api/v1/agents/accounts/{accountId}", id: "removeAgentAccount", tag: "agents",
			summary: "Sign an account out and remove it", pathParams: []any{controllers.AgentAccountIDParam{}},
			resps: []respUnit{{http.StatusOK, controllers.AgentAccountsResponse{}}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/refresh", id: "refreshAgents", tag: "agents",
			summary: "Refresh the cached local agent adapter catalog",
			resps: []respUnit{
				{http.StatusOK, controllers.RefreshAgentsResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/probe", id: "probeAgent", tag: "agents",
			summary:    "Ensure launch-fresh readiness for one agent adapter",
			pathParams: []any{controllers.AgentIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ProbeAgentResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/installers", id: "listAgentInstallers", tag: "agents",
			summary: "Resolve the safe installation plan for every supported agent harness",
			resps: []respUnit{
				{http.StatusOK, controllers.AgentInstallerCatalogResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/{agent}/update-advisory", id: "getAgentUpdateAdvisory", tag: "agents",
			summary:    "Compare an installed harness version with its known package source",
			pathParams: []any{controllers.AgentIDParam{}, controllers.AgentUpdateAdvisoryQuery{}},
			resps: []respUnit{
				{http.StatusOK, systeminstall.UpdateAdvisory{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/install", id: "startAgentInstall", tag: "agents",
			summary:    "Start an asynchronous install, reinstall, or update for one fixed agent harness",
			pathParams: []any{controllers.AgentIDParam{}},
			reqBody:    controllers.StartAgentInstallRequest{}, optionalReqBody: true,
			resps: []respUnit{
				{http.StatusAccepted, controllers.AgentInstallResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/install/cancel", id: "cancelAgentInstall", tag: "agents",
			summary:    "Cancel an update that is waiting for the harness's sessions to be idle",
			pathParams: []any{controllers.AgentIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.AgentInstallResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/install-jobs", id: "listAgentInstallJobs", tag: "agents",
			summary: "Return the latest durable install job for every agent harness",
			resps: []respUnit{
				{http.StatusOK, controllers.AgentInstallJobsResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/verify", id: "verifyAgentInstall", tag: "agents",
			summary:    "Verify an installed harness without reinstalling or probing authentication",
			pathParams: []any{controllers.AgentIDParam{}},
			resps: []respUnit{
				{http.StatusAccepted, controllers.AgentInstallResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/{agent}/install", id: "getAgentInstallStatus", tag: "agents",
			summary:    "Get the current or last install job for one agent harness",
			pathParams: []any{controllers.AgentIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.AgentInstallResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/{agent}/models", id: "getAgentModels", tag: "agents",
			summary:    "Return the cached model picker for one agent, discovering it on first use",
			pathParams: []any{controllers.AgentIDParam{}, controllers.AgentModelsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.AgentModelsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/{agent}/models/efforts", id: "getAgentModelEfforts", tag: "agents",
			summary:    "Probe the reasoning levels one advertised model offers, without rediscovering the model list",
			pathParams: []any{controllers.AgentIDParam{}, controllers.AgentModelEffortsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.AgentModelEffortsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/agents/{agent}/skills", id: "listAgentSkills", tag: "agents",
			summary:    "List the skills an agent offers in a project, read from its skill folders without a session",
			pathParams: []any{controllers.AgentIDParam{}, controllers.AgentSkillsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ConversationSkillsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/agents/{agent}/models/refresh", id: "refreshAgentModels", tag: "agents",
			summary:    "Refresh and cache the model picker for one agent",
			pathParams: []any{controllers.AgentIDParam{}, controllers.AgentModelsRefreshQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.AgentModelsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// mobileOperations declares the 5 /mobile control operations. These are
// mounted on the loopback router (mountMobile in router.go), not the REST
// /api/v1 group — only the desktop/CLI may enable, disable, or regenerate the
// phone's LAN access; the phone never toggles its own connection. Must stay
// 1:1 with the routes mountMobile registers (enforced by the parity test).
func mobileOperations() []operation {
	return []operation{
		{
			method: http.MethodPost, path: "/api/v1/remote-host/account-token", id: "issueRemoteHostAccountToken", tag: "mobile",
			summary: "Issue a host-scoped account credential using the pairing password or a device token",
			resps: []respUnit{
				{http.StatusOK, controllers.RemoteHostAccountTokenResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/remote-host/devices", id: "pairRemoteHostDevice", tag: "mobile",
			summary:         "Exchange a one-time pairing code, or the pairing password, for this device's own token",
			reqBody:         controllers.PairDeviceRequest{},
			optionalReqBody: true,
			resps: []respUnit{
				{http.StatusOK, controllers.PairDeviceResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusUnauthorized, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/pairing-code", id: "createMobilePairingCode", tag: "mobile",
			summary: "Make a one-time code a new device exchanges for its own token",
			resps: []respUnit{
				{http.StatusOK, controllers.PairingCodeResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/require-device-credentials", id: "setMobileRequireDeviceCredentials", tag: "mobile",
			summary: "Refuse or accept the pairing password on the remote listener",
			reqBody: controllers.SetRequireDeviceCredentialsRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/view-only", id: "setMobileViewOnly", tag: "mobile",
			summary: "Give the account's devices view only or full access to this machine",
			reqBody: controllers.SetViewOnlyRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/mobile/status", id: "getMobileStatus", tag: "mobile",
			summary: "Check whether Connect Mobile's LAN bridge is enabled",
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/remote-access", id: "startMobileRemoteAccess", tag: "mobile",
			summary: "Look for a connector again and start it, without rotating the password",
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/enable", id: "enableMobile", tag: "mobile",
			summary: "Enable the Connect Mobile LAN bridge and issue a fresh password",
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/enable-lan-only", id: "enableMobileLANOnly", tag: "mobile",
			summary: "Enable the authenticated LAN bridge without a managed public tunnel",
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/enable-tunnel-only", id: "enableMobileTunnelOnly", tag: "mobile",
			summary: "Enable the authenticated listener on loopback for a managed tunnel",
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/disable", id: "disableMobile", tag: "mobile",
			summary: "Disable the Connect Mobile LAN bridge",
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/regenerate", id: "regenerateMobile", tag: "mobile",
			summary: "Revoke every device: rotate the pairing password, remove all device tokens and unlink the account",
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/secure-pairing", id: "setMobileSecurePairing", tag: "mobile",
			summary: "Turn TLS-over-Tailscale secure pairing on or off",
			reqBody: controllers.SetSecurePairingRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/keep-awake", id: "setMobileKeepAwake", tag: "mobile",
			summary: "Keep this Mac from idle-sleeping while Connect Mobile is on",
			reqBody: controllers.SetKeepAwakeRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/browser-control", id: "setMobileBrowserRemoteAccess", tag: "mobile",
			summary: "Allow or deny paired-device access to the desktop browser",
			reqBody: controllers.SetBrowserRemoteAccessRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/mobile/tailscale", id: "setMobileUseTailscale", tag: "mobile",
			summary: "Reach this computer from phones only through Tailscale HTTPS, or through Orchestrator's tunnel again",
			reqBody: controllers.SetUseTailscaleRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MobileStatusResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
	}
}

// mobileDeviceOperations declares the desktop-only mobile device roster
// routes. These sit under /api/v1/mobile — like mobileOperations above — so
// they inherit the LAN listener's transport-level block; a paired phone can
// neither list nor manage the household's other devices. Must stay 1:1 with
// the routes mountMobileDevices registers (enforced by the parity test).
func mobileDeviceOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/mobile/devices", id: "listMobileDevices", tag: "mobile",
			summary: "List the devices that can reach this host, with their live status",
			resps: []respUnit{
				{http.StatusOK, controllers.MobileDevicesResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/mobile/devices/{id}", id: "removeMobileDevice", tag: "mobile",
			summary:    "Remove a device: revoke its token and stop its notifications",
			pathParams: []any{controllers.MobileDeviceIDParam{}},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
	}
}

// importOperations declares the /import operations. Must stay 1:1 with
// the routes ImportController.Register mounts (enforced by the parity test).
func importOperations() []operation {
	return []operation{
		{method: http.MethodGet, path: "/api/v1/session-import", id: "scanSessionImport", tag: "import", summary: "Preview readable local agent histories from Git folders and Standalone", resps: []respUnit{{http.StatusOK, sessionimport.Preview{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}}},
		{method: http.MethodPost, path: "/api/v1/session-import", id: "importSelectedSessions", tag: "import", summary: "Import selected histories as idle AO sessions without starting providers", reqBody: controllers.SessionImportRequest{}, resps: []respUnit{{http.StatusOK, controllers.SessionImportResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}}},

		{
			method: http.MethodGet, path: "/api/v1/import", id: "getImportStatus", tag: "import",
			summary: "Check whether a legacy AO install is available to import",
			resps: []respUnit{
				{http.StatusOK, controllers.ImportStatusResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/import", id: "runImport", tag: "import",
			summary: "Run the legacy AO project import through the daemon store",
			resps: []respUnit{
				{http.StatusOK, controllers.ImportRunResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/imports/validate", id: "validateImport", tag: "import",
			summary: "Validate a selected folder for project import onboarding",
			reqBody: importsvc.ImportValidationInput{},
			resps: []respUnit{
				{http.StatusOK, importsvc.ImportValidationResult{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/imports/prepare-git", id: "prepareImportGit", tag: "import",
			summary: "Run approved Git preparation actions for project import onboarding",
			reqBody: importsvc.GitPreparationInput{},
			resps: []respUnit{
				{http.StatusOK, importsvc.GitPreparationResult{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/imports/github-owners", id: "listImportGitHubOwners", tag: "import",
			summary: "List the GitHub accounts gh on this machine can create a project's repository under",
			resps: []respUnit{
				{http.StatusOK, importsvc.GitHubOwnersResult{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/imports/github-availability", id: "checkImportGitHubAvailability", tag: "import",
			summary:    "Check whether a GitHub repository name is free to create for a project import",
			pathParams: []any{importsvc.GitHubAvailabilityQuery{}},
			resps: []respUnit{
				{http.StatusOK, importsvc.GitHubAvailabilityResult{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// fsOperations declares the read-only filesystem-browsing operations. Must stay
// 1:1 with the routes FSController.Register mounts (enforced by the parity test).
func fsOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/fs/dirs", id: "listDirs", tag: "fs",
			summary:    "List the subdirectories of a directory on the daemon host",
			pathParams: []any{controllers.ListDirsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListDirsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
	}
}

// devOperations declares developer-only API operations. Must stay 1:1 with
// the routes DevController.Register mounts (enforced by the parity test).
func devOperations() []operation {
	return []operation{
		{
			method: http.MethodPost, path: "/api/v1/dev/import-projects", id: "runDevImportProjects", tag: "dev",
			summary: "Run the developer project-registry import through the daemon store",
			reqBody: controllers.DevImportProjectsRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.DevImportProjectsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

func notificationOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/notifications", id: "listNotifications", tag: "notifications",
			summary:    "List notification history",
			pathParams: []any{controllers.ListNotificationsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListNotificationsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/notifications/{id}", id: "markNotificationRead", tag: "notifications",
			summary:    "Mark a notification read",
			pathParams: []any{controllers.NotificationIDParam{}},
			reqBody:    controllers.MarkNotificationReadRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.NotificationEnvelope{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/notifications/{id}", id: "deleteNotification", tag: "notifications",
			summary:    "Delete a notification",
			pathParams: []any{controllers.NotificationIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.NotificationEnvelope{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/notifications/read-all", id: "markAllNotificationsRead", tag: "notifications",
			summary: "Mark notifications read",
			reqBody: controllers.MarkAllNotificationsReadRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MarkAllNotificationsReadResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/notifications/stream", id: "streamNotifications", tag: "notifications",
			summary:    "Stream notification changes",
			pathParams: []any{controllers.NotificationStreamQuery{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/event-stream"},
		},
		{
			method: http.MethodDelete, path: "/api/v1/notifications", id: "clearNotifications", tag: "notifications",
			summary: "Clear all notifications",
			resps: []respUnit{
				{http.StatusOK, controllers.ClearNotificationsResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// attentionOperations declares the /attention operations. Must stay 1:1 with
// the routes AttentionController.Register mounts (enforced by the parity test).
func attentionOperations() []operation {
	return []operation{
		{
			method: http.MethodPut, path: "/api/v1/attention/{clientId}", id: "reportAttention", tag: "push",
			summary:    "Report whether the person is using this desktop app, holding back phone pushes while they are",
			pathParams: []any{controllers.AttentionClientIDParam{}},
			reqBody:    controllers.ReportAttentionRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/attention/{clientId}", id: "forgetAttention", tag: "push",
			summary:    "End this desktop app's attention lease, as when it quits",
			pathParams: []any{controllers.AttentionClientIDParam{}},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// reviewOperations declares the session-scoped /reviews operations. Must stay
// 1:1 with the routes ReviewsController.Register mounts (enforced by the parity
// test).
// pushOperations declares the /push/devices operations. Must stay 1:1 with the
// routes PushController.Register mounts (enforced by the parity test).
func pushOperations() []operation {
	return []operation{
		{
			method: http.MethodPost, path: "/api/v1/push/devices", id: "registerPushDevice", tag: "push",
			summary: "Register (upsert) a phone's Expo push token",
			reqBody: controllers.RegisterPushDeviceRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.PushDeviceEnvelope{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusRequestEntityTooLarge, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/push/devices/{token}", id: "unregisterPushDevice", tag: "push",
			summary:    "Unregister a phone's Expo push token, leaving it paired",
			pathParams: []any{controllers.PushDeviceTokenParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.UnregisterPushDeviceResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/push/pairings/{id}", id: "unpairPushDevice", tag: "push",
			summary:    "Unpair this phone from the daemon, removing it from the roster",
			pathParams: []any{controllers.PushPairingIDParam{}},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// webhookOperations declares the /webhook operations. Must stay 1:1 with the
// routes WebhookController.Register mounts (enforced by the parity test).
func webhookOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/webhook", id: "getWebhook", tag: "webhook",
			summary: "Show whether a notification webhook is set, and its host",
			resps: []respUnit{
				{http.StatusOK, controllers.WebhookResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/webhook", id: "putWebhook", tag: "webhook",
			summary: "Save the webhook that receives one POST per new notification",
			reqBody: controllers.PutWebhookRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.WebhookResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/webhook", id: "deleteWebhook", tag: "webhook",
			summary: "Remove the notification webhook",
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/{sessionId}/owner", id: "putSessionOwner", tag: "webhook",
			summary:    "Set the outside bot that owns a session; events of the session also go to its webhook",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.PutSessionOwnerRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionOwnerResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/owner", id: "deleteSessionOwner", tag: "webhook",
			summary:    "Clear the outside bot that owns a session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionOwnerResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/webhook/test", id: "testWebhook", tag: "webhook",
			summary: "Send one test event to the webhook and report its answer",
			resps: []respUnit{
				{http.StatusOK, controllers.WebhookTestResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

func reviewOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/reviews", id: "listReviews", tag: "reviews",
			summary:    "List a worker's code-review runs",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListReviewsResponse{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/reviews/trigger", id: "triggerReview", tag: "reviews",
			summary:    "Trigger a code review of a worker's PR",
			pathParams: []any{controllers.SessionIDParam{}},
			// Optional: an empty body runs under the project's configured reviewer.
			reqBody:         controllers.TriggerReviewRequest{},
			optionalReqBody: true,
			resps: []respUnit{
				{http.StatusOK, controllers.TriggerReviewResponse{}},
				{http.StatusCreated, controllers.TriggerReviewResponse{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/reviews/comments/resolve", id: "resolveReviewComment", tag: "reviews",
			summary:    "Resolve an external review comment thread",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ResolveReviewCommentRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ResolveReviewCommentResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/reviews/rerequest", id: "requestRereview", tag: "reviews",
			summary:    "Ask an external reviewer to re-review a worker's PR",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.RequestRereviewRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.RequestRereviewResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/reviews/cancel", id: "cancelReview", tag: "reviews",
			summary:    "Cancel a running code review",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.CancelReviewResponse{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/reviews/kill", id: "killReviewSession", tag: "reviews",
			summary:    "Archive a worker's reviewer and hide its surface while retaining history",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.KillReviewResponse{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/reviews/restore", id: "restoreReviewSession", tag: "reviews",
			summary:    "Restore a worker's reviewer terminal session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.RestoreReviewResponse{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/reviews/switch", id: "switchReviewSession", tag: "reviews",
			summary:    "Switch a worker's reviewer harness",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetSessionReviewerRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ListReviewsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/reviews/submit", id: "submitReview", tag: "reviews",
			summary:    "Record a reviewer's result for a worker's PR",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SubmitReviewInput{},
			resps: []respUnit{
				{http.StatusOK, controllers.ReviewRunResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

type eventsQuery struct {
	After  *string `query:"after,omitempty" description:"Replay events after a non-negative sequence, or use latest to start at the current head. Last-Event-ID overrides latest on reconnect."`
	Deltas *string `query:"deltas,omitempty" description:"Set to 1 to also stream live assistant chat_delta frames without advancing the CDC cursor."`
}

func eventOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/events", id: "streamEvents", tag: "events",
			summary:    "Stream CDC events with durable replay",
			pathParams: []any{eventsQuery{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{status: http.StatusBadRequest, body: envelope.APIError{}},
				{status: http.StatusInternalServerError, body: envelope.APIError{}},
				{status: http.StatusNotImplemented, body: envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/event-stream"},
		},
	}
}

// projectOperations declares the canonical /projects operations. The set must
// stay 1:1 with the routes ProjectsController.Register mounts —
// TestRouteSpecParity fails the build otherwise.
func projectOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/projects", id: "listProjects", tag: "projects",
			summary: "List all registered projects (active + degraded)",
			resps: []respUnit{
				{http.StatusOK, controllers.ListProjectsResponse{}},
				{http.StatusNotModified, nil},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/projects", id: "addProject", tag: "projects",
			summary: "Register a new project from a git repository path",
			reqBody: projectsvc.AddInput{},
			resps: []respUnit{
				{http.StatusCreated, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/projects/clone", id: "cloneProject", tag: "projects",
			summary: "Clone and register a project from a git repository URL",
			reqBody: projectsvc.CloneInput{},
			resps: []respUnit{
				{http.StatusCreated, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/projects/clone/check", id: "checkCloneDestination", tag: "projects",
			summary: "Check a clone destination and normalize its repository URL without network access",
			reqBody: projectsvc.CloneInput{},
			resps: []respUnit{
				{http.StatusOK, projectsvc.CloneDestination{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/projects/clone/prepare", id: "prepareCloneProject", tag: "projects",
			summary: "Clone a project without registering it so Git setup can be completed",
			reqBody: projectsvc.CloneInput{},
			resps: []respUnit{
				{http.StatusOK, projectsvc.ClonePreparationResult{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/projects/clone/prepare/stream", id: "prepareCloneProjectStream", tag: "projects",
			summary: "Clone a project without registering it, streaming each git step as a server-sent event",
			reqBody: projectsvc.CloneInput{},
			resps: []respUnit{
				{http.StatusOK, controllers.ClonePrepareStreamEvent{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/event-stream"},
		},
		{
			method: http.MethodPost, path: "/api/v1/projects/clone/cleanup", id: "cleanupPreparedClone", tag: "projects",
			summary: "Remove an abandoned clone created for project preparation",
			reqBody: projectsvc.ClonePreparationCleanupInput{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/projects/initialize", id: "initializeProjectRepository", tag: "projects",
			summary: "Initialize a selected folder as a Git repository with an initial commit",
			reqBody: projectsvc.InitializeRepositoryInput{},
			resps: []respUnit{
				{http.StatusOK, projectsvc.InitializeRepositoryResult{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		}, {
			method: http.MethodGet, path: "/api/v1/projects/{id}", id: "getProject", tag: "projects",
			summary:    "Fetch one project; discriminates ok vs degraded",
			pathParams: []any{controllers.ProjectIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.GetProjectResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/projects/{id}", id: "updateProjectSettings", tag: "projects",
			summary:    "Atomically replace a project's display name and config",
			pathParams: []any{controllers.ProjectIDParam{}},
			reqBody:    projectsvc.UpdateSettingsInput{},
			resps: []respUnit{
				{http.StatusOK, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/projects/{id}/config", id: "setProjectConfig", tag: "projects",
			summary:    "Replace a project's per-project config",
			pathParams: []any{controllers.ProjectIDParam{}},
			reqBody:    projectsvc.SetConfigInput{},
			resps: []respUnit{
				{http.StatusOK, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/projects/{id}/permissions", id: "setProjectPermissions", tag: "projects",
			summary:    "Remember project permissions for future sessions",
			pathParams: []any{controllers.ProjectIDParam{}},
			reqBody:    projectsvc.SetPermissionsInput{},
			resps: []respUnit{
				{http.StatusOK, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/projects/{id}/permissions", id: "forgetProjectPermissions", tag: "projects",
			summary:    "Forget remembered project permissions",
			pathParams: []any{controllers.ProjectIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/projects/{id}/reviews", id: "setProjectReviews", tag: "projects",
			summary:    "Review every pull request of the project with one reviewer, or turn the question about them on or off",
			pathParams: []any{controllers.ProjectIDParam{}},
			reqBody:    projectsvc.SetReviewsInput{},
			resps: []respUnit{
				{http.StatusOK, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/projects/{id}/instructions", id: "setProjectInstructions", tag: "projects",
			summary:    "Atomically update a project's standing worker and/or orchestrator instructions",
			pathParams: []any{controllers.ProjectIDParam{}},
			reqBody:    projectsvc.SetInstructionsInput{},
			resps: []respUnit{
				{http.StatusOK, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/projects/{id}/identity", id: "setOrchestratorIdentity", tag: "projects",
			summary:    "Edit a project's bot: name, color, objective and set-up state",
			pathParams: []any{controllers.ProjectIDParam{}},
			reqBody:    projectsvc.SetIdentityInput{},
			resps: []respUnit{
				{http.StatusOK, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/projects/{id}/repos", id: "listProjectRepos", tag: "projects",
			summary:    "List a project's repos",
			pathParams: []any{controllers.ProjectIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ProjectReposResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/projects/{id}/repos", id: "addProjectRepo", tag: "projects",
			summary:    "Add a repo from anywhere on disk to a project",
			pathParams: []any{controllers.ProjectIDParam{}},
			reqBody:    projectsvc.AddRepoInput{},
			resps: []respUnit{
				{http.StatusCreated, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/projects/{id}/repos/{name}", id: "updateProjectRepo", tag: "projects",
			summary:    "Replace one repo's own setup",
			pathParams: []any{controllers.ProjectRepoParam{}},
			reqBody:    projectsvc.UpdateRepoInput{},
			resps: []respUnit{
				{http.StatusOK, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/projects/{id}/repos/{name}", id: "removeProjectRepo", tag: "projects",
			summary:    "Remove a repo added to a project; scanned repos follow the folder",
			pathParams: []any{controllers.ProjectRepoParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ProjectResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/projects/{id}", id: "removeProject", tag: "projects",
			summary:    "Remove a project; stops sessions, cleans workspaces, unregisters",
			pathParams: []any{controllers.ProjectIDParam{}},
			resps: []respUnit{
				{http.StatusOK, projectsvc.RemoveResult{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
	}
}

func sessionOperations() []operation {
	return []operation{
		{
			method: http.MethodGet, path: "/api/v1/sessions", id: "listSessions", tag: "sessions",
			summary:    "List sessions",
			pathParams: []any{controllers.ListSessionsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListSessionsResponse{}},
				{http.StatusNotModified, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions", id: "spawnSession", tag: "sessions",
			summary: "Spawn a new agent session",
			reqBody: controllers.SpawnSessionRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.SpawnSessionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/cloud-spawns", id: "cloudSpawnSession", tag: "sessions",
			summary: "Start a session a Cloud session asked for",
			reqBody: controllers.CloudSpawnRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.SpawnSessionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/cloud-access", id: "checkCloudAccess", tag: "sessions",
			summary: "Check that the owner let a Cloud session use this computer, and ask them if not",
			reqBody: controllers.CheckCloudAccessRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/cloud-access-requests", id: "listCloudAccessRequests", tag: "sessions",
			summary: "List the Cloud sessions waiting for the owner's answer",
			resps: []respUnit{
				{http.StatusOK, controllers.CloudAccessRequestsResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/cloud-access-requests/{cloudSessionId}", id: "answerCloudAccessRequest", tag: "sessions",
			summary:    "Let a Cloud session use this computer, or not",
			pathParams: []any{controllers.CloudSessionIDParam{}},
			reqBody:    controllers.AnswerCloudAccessRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}", id: "getSession", tag: "sessions",
			summary:    "Fetch one session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/pin", id: "pinSession", tag: "sessions",
			summary:    "Pin a session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/read", id: "markSessionRead", tag: "sessions",
			summary:    "Mark a session read up to a reply, or its last reply unread",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.MarkSessionReadRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/pin", id: "unpinSession", tag: "sessions",
			summary:    "Unpin a session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/preview", id: "getSessionPreview", tag: "sessions",
			summary:    "Discover a browser preview URL for a session workspace",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionPreviewResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/preview", id: "setSessionPreview", tag: "sessions",
			summary:    "Set (or autodetect) the browser preview URL for a session",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetSessionPreviewRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/preview", id: "clearSessionPreview", tag: "sessions",
			summary:    "Clear the browser preview URL for a session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/preview/server", id: "getSessionPreviewServer", tag: "sessions",
			summary:    "Get the managed preview server status for a session",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}, controllers.PreviewCapabilityHeader{}},
			resps: []respUnit{
				{http.StatusOK, controllers.PreviewServerStatusResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/preview/server", id: "startSessionPreviewServer", tag: "sessions",
			summary:    "Start a session-owned server from .ao/launch.json and open its application preview",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}, controllers.PreviewCapabilityHeader{}},
			reqBody:    controllers.StartPreviewServerRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.PreviewServerStatusResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusRequestTimeout, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusGatewayTimeout, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/preview/server", id: "stopSessionPreviewServer", tag: "sessions",
			summary:    "Stop the managed preview server for a session",
			pathParams: []any{controllers.SessionIDParam{}, controllers.BrowserCapabilityHeader{}, controllers.PreviewCapabilityHeader{}},
			resps: []respUnit{
				{http.StatusOK, controllers.PreviewServerStatusResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/preview/files/*", id: "getSessionPreviewFile", tag: "sessions",
			summary:    "Serve a static browser preview file from a session workspace or artifact directory",
			pathParams: []any{controllers.SessionIDParam{}, controllers.PreviewFileQuery{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/html"},
		},
		{
			method: http.MethodHead, path: "/api/v1/sessions/{sessionId}/preview/files/*", id: "headSessionPreviewFile", tag: "sessions",
			summary:    "Read the headers of a static browser preview file from a session workspace or artifact directory",
			pathParams: []any{controllers.SessionIDParam{}, controllers.PreviewFileQuery{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, ""},
				{http.StatusInternalServerError, ""},
				{http.StatusNotImplemented, ""},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/preview/artifacts/*", id: "getSessionPreviewArtifact", tag: "sessions",
			summary:    "Serve a selected static browser preview file from the session artifact directory",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/html"},
		},
		{
			method: http.MethodHead, path: "/api/v1/sessions/{sessionId}/preview/artifacts/*", id: "headSessionPreviewArtifact", tag: "sessions",
			summary:    "Read the headers of a selected static browser preview file from the session artifact directory",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, ""},
				{http.StatusInternalServerError, ""},
				{http.StatusNotImplemented, ""},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/artifact-files/*", id: "getSessionArtifactFile", tag: "sessions",
			summary:    "Serve a session artifact file sandboxed, an HTML page with the render theme bootstrap",
			pathParams: []any{controllers.SessionIDParam{}, renderSourceQuery{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/html"},
		},
		{
			method: http.MethodHead, path: "/api/v1/sessions/{sessionId}/artifact-files/*", id: "headSessionArtifactFile", tag: "sessions",
			summary:    "Read the headers of a session artifact file",
			pathParams: []any{controllers.SessionIDParam{}, renderSourceQuery{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, ""},
				{http.StatusInternalServerError, ""},
				{http.StatusNotImplemented, ""},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/kept-artifacts", id: "listKeptArtifacts", tag: "sessions",
			summary: "List the artifacts no session or project lists: those of sessions deleted with their artifacts kept, and of sessions in removed projects",
			resps: []respUnit{
				{http.StatusOK, controllers.ListKeptArtifactsResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/artifact-events", id: "streamSessionArtifactChanges", tag: "sessions",
			summary:    "Stream changes to the files in a session's artifact directory",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/event-stream"},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/canvas", id: "getSessionCanvas", tag: "sessions",
			summary:    "Read a session's design canvas: the frames an agent drew and where they sit",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.CanvasResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/canvas/frames", id: "putSessionCanvasFrames", tag: "sessions",
			summary:    "Create or update frames on a session's design canvas in one change",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.PutCanvasFramesRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.PutCanvasFramesResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/canvas/frames/delete", id: "deleteSessionCanvasFrames", tag: "sessions",
			summary:    "Remove frames from a session's design canvas",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.DeleteCanvasFramesRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.CanvasResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/canvas/frames/{frameId}", id: "getSessionCanvasFrame", tag: "sessions",
			summary:    "Serve a canvas frame's page as a sandboxed HTML document",
			pathParams: []any{controllers.SessionIDParam{}, controllers.CanvasFrameIDParam{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/html"},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/canvas/frames/{frameId}/source", id: "getSessionCanvasFrameSource", tag: "sessions",
			summary:    "Read a canvas frame's page as the agent wrote it",
			pathParams: []any{controllers.SessionIDParam{}, controllers.CanvasFrameIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.CanvasFrameSourceResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/canvas/export", id: "exportSessionCanvasFrames", tag: "sessions",
			summary:    "Keep canvas frames as session artifacts, one HTML file per frame",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ExportCanvasFramesRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ExportCanvasFramesResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/canvas/comments", id: "addSessionCanvasComment", tag: "sessions",
			summary:    "Pin a comment on a frame of a session's design canvas",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.AddCanvasCommentRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.AddCanvasCommentResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/canvas/comments/resolve", id: "resolveSessionCanvasComments", tag: "sessions",
			summary:    "Resolve comments on a session's design canvas, removing them",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ResolveCanvasCommentsRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.CanvasResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/canvas/comments/sent", id: "markSessionCanvasCommentsSent", tag: "sessions",
			summary:    "Mark comments on a session's design canvas as sent to the agent",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ResolveCanvasCommentsRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.CanvasResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/canvas/events", id: "streamSessionCanvasChanges", tag: "sessions",
			summary:    "Stream changes to a session's design canvas",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/event-stream"},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/artifact-files", id: "deleteSessionArtifactFile", tag: "sessions",
			summary:    "Delete one file from a session's artifact directory and return the session with its refreshed artifact list",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ArtifactFileQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/{sessionId}/artifact-files", id: "updateSessionArtifactFile", tag: "sessions",
			summary:    "Replace the text content of one file in a session's artifact directory",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.UpdateArtifactFileRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ArtifactFileResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/artifact-versions", id: "listSessionArtifactVersions", tag: "sessions",
			summary:    "List the saved versions of one file in a session's artifact directory",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ArtifactVersionQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListArtifactVersionsResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/artifact-versions/{version}", id: "getSessionArtifactVersion", tag: "sessions",
			summary:    "Read one saved version of an artifact file",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ArtifactVersionParam{}, controllers.ArtifactVersionQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ArtifactVersionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/artifact-snapshots", id: "prepareArtifactSnapshot", tag: "sessions",
			summary:    "Copy and hash one artifact file, and the files an HTML page uses, for a client publishing it as a share link",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.PrepareArtifactSnapshotRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.ArtifactSnapshotResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusRequestEntityTooLarge, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/artifact-snapshots/{snapshotId}", id: "getArtifactSnapshot", tag: "sessions",
			summary:    "Read a prepared artifact snapshot and its upload progress",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ArtifactSnapshotParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ArtifactSnapshotResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/artifact-snapshots/{snapshotId}", id: "discardArtifactSnapshot", tag: "sessions",
			summary:    "Discard a prepared artifact snapshot and stop its uploads",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ArtifactSnapshotParam{}},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/artifact-snapshots/{snapshotId}/part-hashes", id: "artifactSnapshotPartHashes", tag: "sessions",
			summary:    "Hash one file of a snapshot in parts of the size its upload was started with",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ArtifactSnapshotParam{}},
			reqBody:    controllers.ArtifactSnapshotPartHashesRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ArtifactSnapshotPartHashesResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/artifact-snapshots/{snapshotId}/uploads", id: "uploadArtifactSnapshot", tag: "sessions",
			summary:    "Send parts of one file of a snapshot to presigned https storage URLs; carries no credential",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ArtifactSnapshotParam{}},
			reqBody:    controllers.UploadArtifactSnapshotRequest{},
			resps: []respUnit{
				{http.StatusAccepted, controllers.ArtifactSnapshotResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/artifact-snapshots/{snapshotId}/share-record", id: "recordArtifactSnapshotShare", tag: "sessions",
			summary:    "Record that a snapshot was published as a share link, as the desktop records its own publish",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ArtifactSnapshotParam{}},
			reqBody:    controllers.RecordSnapshotShareRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/share-links", id: "listShareLinkRecords", tag: "sessions",
			summary: "List which share link each artifact file was published to",
			resps:   []respUnit{{http.StatusOK, controllers.ShareLinksResponse{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/share-links", id: "listSessionShareLinkRecords", tag: "sessions",
			summary:    "List which share link each of one session's artifact files was published to",
			pathParams: []any{controllers.SessionIDParam{}},
			resps:      []respUnit{{http.StatusOK, controllers.ShareLinksResponse{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPut, path: "/api/v1/share-links", id: "setShareLinkRecord", tag: "sessions",
			summary: "Record the share link one artifact file was published to",
			reqBody: controllers.SetShareLinkRequest{},
			resps:   []respUnit{{http.StatusNoContent, nil}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/share-links/access", id: "setShareLinkRecordAccess", tag: "sessions",
			summary: "Record who a share link opens for now",
			reqBody: controllers.ShareLinkAccessRequest{},
			resps:   []respUnit{{http.StatusNoContent, nil}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/share-links/adopt", id: "adoptShareLinkRecord", tag: "sessions",
			summary: "Move a file's share link record to another key, unless that key has one",
			reqBody: controllers.AdoptShareLinkRequest{},
			resps:   []respUnit{{http.StatusNoContent, nil}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/share-links/sync", id: "syncShareLinkRecords", tag: "sessions",
			summary: "Bring share link records up to date with the person's list of links",
			reqBody: controllers.SyncShareLinksRequest{},
			resps:   []respUnit{{http.StatusNoContent, nil}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodDelete, path: "/api/v1/share-links/{shareId}", id: "forgetShareLinkRecords", tag: "sessions",
			summary:    "Drop every record of a share link after it is unpublished",
			pathParams: []any{controllers.ShareLinkIDParam{}},
			resps:      []respUnit{{http.StatusNoContent, nil}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/artifact-registrations", id: "registerSessionArtifacts", tag: "sessions",
			summary:    "Register files in the session's artifact directory as its deliverables",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.RegisterArtifactsRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.RegisterArtifactsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/artifact-versions/sync", id: "syncSessionArtifactVersions", tag: "sessions",
			summary:    "Record an artifact file's unrecorded edit, then list its saved versions",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SyncArtifactVersionsRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ListArtifactVersionsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/artifact-versions/restore", id: "restoreSessionArtifactVersion", tag: "sessions",
			summary:    "Restore an artifact file to an earlier saved version",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.RestoreArtifactVersionRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ArtifactFileResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/preview/app/*", id: "getSessionPreviewApp", tag: "sessions",
			summary:      "Proxy the running session-owned application preview",
			pathParams:   []any{controllers.SessionIDParam{}},
			resps:        []respUnit{{http.StatusOK, ""}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}},
			contentTypes: map[int]string{http.StatusOK: "text/html"},
		},
		{
			method: http.MethodHead, path: "/api/v1/sessions/{sessionId}/preview/app/*", id: "headSessionPreviewApp", tag: "sessions",
			summary:    "Read headers from the running session-owned application preview",
			pathParams: []any{controllers.SessionIDParam{}},
			resps:      []respUnit{{http.StatusOK, ""}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/preview/app/*", id: "postSessionPreviewApp", tag: "sessions",
			summary:    "Send a request to the running session-owned application preview",
			pathParams: []any{controllers.SessionIDParam{}},
			resps:      []respUnit{{http.StatusOK, ""}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/{sessionId}/preview/app/*", id: "putSessionPreviewApp", tag: "sessions",
			summary:    "Send a request to the running session-owned application preview",
			pathParams: []any{controllers.SessionIDParam{}},
			resps:      []respUnit{{http.StatusOK, ""}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}/preview/app/*", id: "patchSessionPreviewApp", tag: "sessions",
			summary:    "Send a request to the running session-owned application preview",
			pathParams: []any{controllers.SessionIDParam{}},
			resps:      []respUnit{{http.StatusOK, ""}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/preview/app/*", id: "deleteSessionPreviewApp", tag: "sessions",
			summary:    "Send a request to the running session-owned application preview",
			pathParams: []any{controllers.SessionIDParam{}},
			resps:      []respUnit{{http.StatusOK, ""}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/agent-browser/*", id: "getSessionAgentBrowser", tag: "sessions",
			summary:      "Proxy the host's agent browser stream viewer (page, stream socket, downloads)",
			pathParams:   []any{controllers.SessionIDParam{}},
			resps:        []respUnit{{http.StatusOK, ""}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusBadGateway, ""}},
			contentTypes: map[int]string{http.StatusOK: "text/html", http.StatusBadGateway: "text/plain"},
		},
		{
			method: http.MethodHead, path: "/api/v1/sessions/{sessionId}/agent-browser/*", id: "headSessionAgentBrowser", tag: "sessions",
			summary:    "Read headers from the host's agent browser stream viewer",
			pathParams: []any{controllers.SessionIDParam{}},
			resps:      []respUnit{{http.StatusOK, ""}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusBadGateway, ""}},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/agent-browser/*", id: "postSessionAgentBrowser", tag: "sessions",
			summary:      "Upload a file into the host's agent browser",
			pathParams:   []any{controllers.SessionIDParam{}},
			resps:        []respUnit{{http.StatusOK, ""}, {http.StatusNotFound, envelope.APIError{}}, {http.StatusBadGateway, ""}},
			contentTypes: map[int]string{http.StatusBadGateway: "text/plain"},
		},
		{
			// The body is the file's raw bytes, streamed to disk with no size cap.
			method: http.MethodPost, path: "/api/v1/attachment-uploads", id: "uploadAttachment", tag: "sessions",
			summary:    "Stream a file to disk for a later attachment to name by uploadId",
			rawReqBody: "application/octet-stream",
			resps: []respUnit{
				{http.StatusCreated, controllers.AttachmentUploadResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/attachments", id: "stageSessionAttachments", tag: "sessions",
			summary:    "Write images into a running session's worktree and return their paths",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.StageSessionAttachmentsRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.StageSessionAttachmentsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/attachments/leases", id: "updateSessionAttachmentLeases", tag: "sessions",
			summary:    "Release or renew files staged for an unsent chat draft",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.UpdateSessionAttachmentLeasesRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.UpdateSessionAttachmentLeasesResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/manifest", id: "getSessionWorkspaceManifest", tag: "sessions",
			summary:    "Get the compact changed-file manifest for the initial workspace review paint",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceManifestResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/history", id: "getSessionWorkspaceHistory", tag: "sessions",
			summary:    "Get lazy commit and upstream metadata for a workspace review",
			pathParams: []any{controllers.SessionIDParam{}, controllers.WorkspaceHistoryQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceHistoryResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/workspace/history/selection", id: "getSessionWorkspaceCommitSelection", tag: "sessions",
			summary:    "Resolve ticked commits, or a view's whole range, to their combined changed files",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.WorkspaceCommitSelectionRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceCommitSelectionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/branches", id: "listSessionWorkspaceBranches", tag: "sessions",
			summary:    "List the local branches and pull requests a workspace review can read, checked-out branch first",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceBranchesResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/files", id: "listSessionWorkspaceFiles", tag: "sessions",
			summary:    "List files in a session workspace with git change status",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListWorkspaceFilesResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/paths", id: "listSessionWorkspaceFilePaths", tag: "sessions",
			summary:    "List the visible file paths in a session workspace, without per-file status",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListWorkspaceFilePathsResponse{}},
				{http.StatusNotModified, nil},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/pr/{prNumber}/files", id: "listSessionPRFiles", tag: "sessions",
			summary:    "List the exact base-to-head changed files for an associated pull request",
			pathParams: []any{controllers.SessionIDParam{}, controllers.PRNumberParam{}, controllers.PRFilesQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListPRFilesResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/pr/{prNumber}/file", id: "getSessionPRFile", tag: "sessions",
			summary:    "Read one file from an associated pull request base-to-head diff",
			pathParams: []any{controllers.SessionIDParam{}, controllers.PRNumberParam{}, controllers.PRFileQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceFileResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/events", id: "streamSessionWorkspaceChanges", tag: "sessions",
			summary:    "Stream session workspace file changes",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/event-stream"},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/conversation/file-references/resolve", id: "resolveFileReference", tag: "sessions",
			summary:    "Resolve the current source of a captured file annotation without modifying it",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ConversationFileReferenceRequest{},
			resps:      []respUnit{{http.StatusOK, controllers.ResolveFileReferenceResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/file", id: "getSessionWorkspaceFile", tag: "sessions",
			summary:    "Read one session workspace file and its git diff",
			pathParams: []any{controllers.SessionIDParam{}, controllers.WorkspaceFileQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceFileResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/{sessionId}/workspace/file", id: "updateSessionWorkspaceFile", tag: "sessions",
			summary:    "Replace one existing text file in a session workspace",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.UpdateWorkspaceFileRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceFileResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/memory/file", id: "getSessionMemoryFile", tag: "sessions",
			summary:    "Read one session or project agent memory file",
			pathParams: []any{controllers.SessionIDParam{}, controllers.MemoryFileQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceFileResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/{sessionId}/memory/file", id: "updateSessionMemoryFile", tag: "sessions",
			summary:    "Replace one existing text file in a session or project agent memory directory",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.UpdateMemoryFileRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceFileResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/workspace/diffs", id: "getSessionWorkspaceDiffs", tag: "sessions",
			summary:    "Read grouped unified patches for a bounded set of workspace files",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.WorkspaceDiffRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceDiffsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/file/revision", id: "getSessionWorkspaceFileRevision", tag: "sessions",
			summary:    "Read one text-capable side of a workspace comparison",
			pathParams: []any{controllers.SessionIDParam{}, controllers.WorkspaceFileRevisionQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceFileRevisionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/pr/{prNumber}/file/revision", id: "getSessionPRFileRevision", tag: "sessions",
			summary:    "Read one text-capable side of a pull request comparison",
			pathParams: []any{controllers.SessionIDParam{}, controllers.PRNumberParam{}, controllers.PRFileRevisionQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceFileRevisionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/search", id: "searchSessionWorkspaceFiles", tag: "sessions",
			summary:    "Search visible workspace file paths",
			pathParams: []any{controllers.SessionIDParam{}, controllers.WorkspaceSearchQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceFileSearchResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/search/content", id: "searchSessionWorkspaceContent", tag: "sessions",
			summary:    "Search the contents of visible workspace files",
			pathParams: []any{controllers.SessionIDParam{}, controllers.WorkspaceContentSearchQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspaceContentSearchResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/resolve", id: "resolveSessionWorkspacePath", tag: "sessions",
			summary:    "Classify a path as a workspace file, a session artifact, a memory file, or neither",
			pathParams: []any{controllers.SessionIDParam{}, controllers.WorkspaceResolveQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.WorkspacePathResolutionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/desktop/sessions/{sessionId}/workspace", id: "getDesktopSessionWorkspace", tag: "sessions",
			summary:    "Resolve a session workspace for the loopback desktop supervisor",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.DesktopWorkspaceLocationResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/desktop/sessions/{sessionId}/artifacts", id: "getDesktopSessionArtifacts", tag: "sessions",
			summary:    "Resolve a session artifact directory for the loopback desktop supervisor",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.DesktopArtifactLocationResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/file/blob", id: "getSessionWorkspaceFileBlob", tag: "sessions",
			summary:    "Read one side of a session workspace image file",
			pathParams: []any{controllers.SessionIDParam{}, controllers.WorkspaceFileBlobQuery{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "application/octet-stream"},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/workspace/tree", id: "listSessionWorkspaceTree", tag: "sessions",
			summary:    "List one directory level of a session workspace's full file tree, git-status decorated",
			pathParams: []any{controllers.SessionIDParam{}, controllers.WorkspaceTreeQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListWorkspaceTreeResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/pr", id: "listSessionPRs", tag: "sessions",
			summary:    "List pull requests owned by a session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListSessionPRsResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/fork-options", id: "getSessionForkOptions", tag: "sessions",
			summary:    "Report whether a session can be forked",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionForkOptionsResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/fork", id: "forkSession", tag: "sessions",
			summary:    "Fork a session at a finished turn",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ForkSessionRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.ForkSessionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/pr/claim", id: "claimSessionPR", tag: "sessions",
			summary:    "Claim an existing pull request for a session",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.ClaimPRRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ClaimPRResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/pr/subscriptions", id: "listSessionPRSubscriptions", tag: "sessions",
			summary:    "List pull request event subscriptions for a session",
			pathParams: []any{controllers.SessionIDParam{}, controllers.ListPRSubscriptionsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ListPRSubscriptionsResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/pr/subscriptions", id: "createSessionPRSubscription", tag: "sessions",
			summary:    "Subscribe a session to background pull request watcher events",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.CreatePRSubscriptionRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.CreatePRSubscriptionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/pr/subscriptions/{subscriptionId}", id: "cancelSessionPRSubscription", tag: "sessions",
			summary:    "Cancel an active pull request event subscription",
			pathParams: []any{controllers.SessionIDParam{}, controllers.PRSubscriptionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.CancelPRSubscriptionResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}", id: "renameSession", tag: "sessions",
			summary:    "Rename a session display name",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.RenameSessionRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.RenameSessionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}/merge-policy", id: "setSessionMergePolicy", tag: "sessions",
			summary:    "Configure whether PR completion terminates the session",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetSessionMergePolicyRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SetSessionMergePolicyResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}/auto-inject-review", id: "setSessionAutoInjectReview", tag: "sessions",
			summary:    "Set the auto-inject review setting for a session",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetSessionAutoInjectReviewRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SetSessionAutoInjectReviewResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPatch, path: "/api/v1/sessions/{sessionId}/auto-inject-ci", id: "setSessionAutoInjectCI", tag: "sessions",
			summary:    "Set automatic CI-failure injection for a session and its PRs",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetSessionAutoInjectCIRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SetSessionAutoInjectCIResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/{sessionId}/reviewer", id: "setSessionReviewer", tag: "sessions",
			summary:    "Set the reviewer harness for a session",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetSessionReviewerRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/{sessionId}/auto-review", id: "setSessionAutoReview", tag: "sessions",
			summary:    "Enable or disable automatic review for a session",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetSessionAutoReviewRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/cleanup", id: "cleanupSessions", tag: "sessions",
			summary:    "Clean up terminated session workspaces",
			pathParams: []any{controllers.CleanupSessionsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.CleanupSessionsResponse{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/restore", id: "restoreSession", tag: "sessions",
			summary:    "Restore a terminated session",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.RestoreSessionRequest{}, optionalReqBody: true,
			resps: []respUnit{
				{http.StatusOK, controllers.RestoreSessionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/transfer", id: "getSessionTransferState", tag: "sessions",
			summary:    "Report where a session moved, if it did",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionTransferStateResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/transfer/prepare", id: "prepareSessionTransfer", tag: "sessions",
			summary:    "Stop a session's agent and hand over its branch, uncommitted work and conversation for another machine",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.PrepareTransferRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionTransferResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/transfer/{transferId}/archive", id: "getSessionTransferArchive", tag: "sessions",
			summary:    "Download the file a prepared transfer carries: its git bundle and conversation",
			pathParams: []any{controllers.SessionIDParam{}, controllers.TransferIDParam{}},
			resps: []respUnit{
				{http.StatusOK, ""},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "application/x-tar"},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/transfer/{transferId}/archive", id: "putSessionTransferArchive", tag: "sessions",
			summary:    "Upload the file a transfer carries, at most 90 MiB; the body is its bytes",
			pathParams: []any{controllers.TransferIDParam{}},
			resps: []respUnit{
				{http.StatusNoContent, ""},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/transfer/{transferId}/cancel", id: "cancelSessionReceive", tag: "sessions",
			summary:    "Block a pending transfer on the destination before resuming its source",
			pathParams: []any{controllers.TransferIDParam{}},
			resps: []respUnit{
				{http.StatusNoContent, ""},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/transfer/receive", id: "receiveSessionTransfer", tag: "sessions",
			summary: "Start a session here that continues one moved from another machine",
			reqBody: controllers.ReceiveTransferRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.ReceiveTransferResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/transfer/commit", id: "commitSessionTransfer", tag: "sessions",
			summary:    "Mark a session as moved to another machine and end it here",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.CommitTransferRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.CommitTransferResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/transfer/cancel", id: "cancelSessionTransfer", tag: "sessions",
			summary:    "Forget an unfinished move so the session can resume here",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.CancelTransferRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.CancelTransferResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/move", id: "startHostMove", tag: "sessions",
			summary:    "Move a session to another computer, run by this daemon; loopback only, since the body carries a token for that computer",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.StartHostMoveRequest{},
			resps: []respUnit{
				{http.StatusAccepted, controllers.HostMoveResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/move-request", id: "requestSessionMove", tag: "sessions",
			summary:    "Record the agent's ask to move its session to another computer; the user picks the computer and accepts",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.RequestMoveBody{},
			resps: []respUnit{
				{http.StatusOK, controllers.MoveRequestResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/move-request", id: "getSessionMoveRequest", tag: "sessions",
			summary:    "The agent's open ask to move its session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.MoveRequestResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/move-request", id: "clearSessionMoveRequest", tag: "sessions",
			summary:    "Close the agent's ask to move its session, answered either way",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.CancelTransferResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/projects/{id}/move", id: "startProjectMove", tag: "projects",
			summary:    "Move a project's live sessions to another computer, the orchestrator first, and hand issue intake over; loopback only",
			pathParams: []any{controllers.ProjectIDParam{}},
			reqBody:    controllers.StartProjectMoveRequest{},
			resps: []respUnit{
				{http.StatusAccepted, controllers.ProjectMoveResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/projects/{id}/move", id: "getProjectMove", tag: "projects",
			summary:    "Where the project's last move stands",
			pathParams: []any{controllers.ProjectIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ProjectMoveResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/move", id: "getHostMove", tag: "sessions",
			summary:    "Where the session's last move run by this daemon stands",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.HostMoveResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/move", id: "cancelHostMove", tag: "sessions",
			summary:    "Stop a move still waiting for its turn, or forget an unfinished move and resume the agent here",
			pathParams: []any{controllers.SessionIDParam{}, controllers.CancelHostMoveQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.CancelTransferResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/exit-agent", id: "exitAgent", tag: "sessions",
			summary:    "Exit the agent while preserving its AO session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ExitAgentResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/resume-agent", id: "resumeAgent", tag: "sessions",
			summary:    "Resume an exited agent in its existing session",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.ResumeAgentResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/move/preview", id: "previewSessionMove", tag: "sessions",
			summary:    "List what a move to AO Cloud would push, or why it cannot move",
			pathParams: []any{controllers.SessionIDParam{}, controllers.MovePreviewQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.MovePreviewResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/move/export", id: "exportSessionMove", tag: "sessions",
			summary:    "Push a stopped session's branch and return its settings and handoff note to move it to AO Cloud",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.MoveExportRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MoveExportResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/move/transcript", id: "getSessionMoveTranscript", tag: "sessions",
			summary:    "Read a stopped session's agent conversation, with its paths replaced for AO Cloud, so the move resumes it there",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.MoveTranscriptResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/move/artifacts", id: "listSessionMoveArtifacts", tag: "sessions",
			summary:    "List every artifact file of a session, for the app to copy them where the session moves",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.MoveArtifactsResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/move/targets", id: "listSessionMoveTargets", tag: "sessions",
			summary:    "List the projects here a session from Orchestrator Cloud could move into, and why one cannot",
			pathParams: []any{controllers.MoveTargetsQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.MoveTargetsResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/move/clone", id: "cloneForSessionMove", tag: "sessions",
			summary: "Clone the repositories of a session that moves here, or wait for the clone that runs",
			reqBody: controllers.MoveCloneRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MoveCloneResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/move/progress", id: "getSessionMoveProgress", tag: "sessions",
			summary:    "Report how far a move is with each repository on this computer",
			pathParams: []any{controllers.MoveProgressQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.MoveProgressResponse{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/move/import", id: "importSessionMove", tag: "sessions",
			summary: "Start a session moved from AO Cloud",
			reqBody: controllers.MoveImportRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MoveImportResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/move/abandon", id: "abandonSessionMove", tag: "sessions",
			summary:    "End a move to AO Cloud that will not finish, leaving the agent stopped",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.MoveAbandonRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MoveAbandonResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/move/cancel", id: "cancelSessionMove", tag: "sessions",
			summary:    "Cancel a move to AO Cloud: the session, its branch and its files stay here as they were, and its agent stays stopped. Refused with MOVE_TOO_LATE once the session is marked as moved",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.MoveCancelRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/move/cancel", id: "cancelSessionMoveHere", tag: "sessions",
			summary: "Cancel a move from AO Cloud and remove what it made here. Refused with MOVE_TOO_LATE once its agent starts here",
			reqBody: controllers.MoveCancelRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/move/complete", id: "completeSessionMove", tag: "sessions",
			summary:    "Mark a session as moved to AO Cloud and archive it here",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.MoveCompleteRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.MoveCompleteResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/saved-terminal", id: "getSavedTerminal", tag: "sessions",
			summary:    "Read the terminal chat an orchestrator had before Orchestrator V2 moved it to Chat",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SavedTerminalQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SavedTerminalResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/sessions/{sessionId}/interface-transition", id: "getSessionInterfaceTransition", tag: "sessions",
			summary:    "Inspect TUI and Chat interface handoff support and progress",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionInterfaceTransitionStatusResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/interface-transition", id: "startSessionInterfaceTransition", tag: "sessions",
			summary:    "Switch a live session between its TUI and Chat controllers",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.StartSessionInterfaceTransitionRequest{},
			resps: []respUnit{
				{http.StatusAccepted, controllers.StartSessionInterfaceTransitionResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}/interface-transition", id: "cancelSessionInterfaceTransition", tag: "sessions",
			summary:    "Cancel an interface handoff before its source controller stops",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusAccepted, controllers.CancelSessionInterfaceTransitionResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/sessions/{sessionId}/interface-transition/{transitionId}/notice-acknowledgement", id: "acknowledgeSessionInterfaceTransitionNotice", tag: "sessions",
			summary:    "Acknowledge a failed or recovered interface handoff notice",
			pathParams: []any{controllers.SessionIDParam{}, controllers.SessionInterfaceTransitionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.InterfaceTransitionNoticeAckResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/kill", id: "killSession", tag: "sessions",
			summary:         "Mark a session terminated and tear down runtime/workspace resources",
			pathParams:      []any{controllers.SessionIDParam{}},
			reqBody:         controllers.KillSessionRequest{},
			optionalReqBody: true,
			resps: []respUnit{
				{http.StatusOK, controllers.KillSessionResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/sessions/{sessionId}", id: "deleteSession", tag: "sessions",
			summary:    "Permanently delete a terminated session whose workspace is released",
			pathParams: []any{controllers.SessionIDParam{}, controllers.DeleteSessionQuery{}},
			resps: []respUnit{
				{http.StatusOK, controllers.DeleteSessionResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				// Conflict: the session is live, its worktree is not cleaned up
				// yet (or cleanup-first kept it), or its turns belong to a
				// conversation that outlives it.
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/rollback", id: "rollbackSession", tag: "sessions",
			summary:    "Undo a partially-completed spawn (delete seed row, or kill if spawn output exists)",
			pathParams: []any{controllers.SessionIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.RollbackSessionResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/send", id: "sendSessionMessage", tag: "sessions",
			summary:    "Send a message to a running session's agent",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SendSessionMessageRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SendSessionMessageResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				// Conflict: the session is terminated, or paused on a permission
				// decision (SESSION_AWAITING_DECISION) — the guarded send refuses
				// to paste into a pending dialog.
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/activity", id: "setSessionActivity", tag: "sessions",
			summary:    "Report an agent activity-state signal for a session",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.SetActivityRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SetActivityResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/sessions/{sessionId}/activity/codewhale", id: "setCodewhaleSessionActivity", tag: "sessions",
			summary:    "Record a Codewhale lifecycle outbox event",
			pathParams: []any{controllers.SessionIDParam{}},
			reqBody:    controllers.CodewhaleLifecycleWebhookRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SetActivityResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusServiceUnavailable, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/reviews/{reviewSessionID}/activity", id: "setReviewActivity", tag: "reviews",
			summary:    "Report a reviewer-owned hook signal",
			pathParams: []any{controllers.ReviewSessionIDParam{}},
			reqBody:    controllers.SetReviewActivityRequest{},
			resps: []respUnit{
				{http.StatusOK, controllers.SetReviewActivityResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/orchestrators", id: "listOrchestrators", tag: "sessions",
			summary: "List orchestrator sessions across projects",
			resps: []respUnit{
				{http.StatusOK, controllers.ListSessionsResponse{}},
				{http.StatusNotModified, nil},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/orchestrators", id: "spawnOrchestrator", tag: "sessions",
			summary: "Spawn an orchestrator session",
			reqBody: controllers.SpawnOrchestratorRequest{},
			resps: []respUnit{
				{http.StatusCreated, controllers.SpawnOrchestratorResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/projects/{id}/orchestrator/ensure-chat", id: "ensureChatOrchestrator", tag: "sessions",
			summary:    "Make sure a project has one orchestrator and that it runs in Chat, starting or switching it as needed",
			pathParams: []any{controllers.ProjectIDParam{}},
			reqBody:    sessionsvc.EnsureChatInput{}, optionalReqBody: true,
			resps: []respUnit{
				{http.StatusOK, sessionsvc.EnsureChatResult{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/orchestrators/delegate", id: "delegateTask", tag: "sessions",
			summary: "Start a worker task and refine its title in the background",
			reqBody: controllers.DelegateTaskRequest{},
			resps: []respUnit{
				{http.StatusAccepted, controllers.DelegateTaskResponse{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/projects/{id}/tasks/prepare", id: "prepareTask", tag: "projects",
			summary:    "Speculatively create the next task's worktree",
			pathParams: []any{controllers.ProjectIDParam{}},
			resps: []respUnit{
				{http.StatusAccepted, controllers.PrepareTaskResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/task-preparations/{token}", id: "cancelTaskPreparation", tag: "projects",
			summary:    "Cancel an unclaimed speculative task worktree",
			pathParams: []any{controllers.TaskPreparationTokenParam{}},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPut, path: "/api/v1/task-preparations/{token}/agent", id: "setTaskAgent", tag: "projects",
			summary:    "Start the selected agent in a prepared task's worktree before it is sent",
			pathParams: []any{controllers.TaskPreparationTokenParam{}},
			reqBody:    controllers.SetTaskAgentRequest{},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodDelete, path: "/api/v1/task-preparations/{token}/agent", id: "stopTaskAgent", tag: "projects",
			summary:    "Stop the agent started for an unsent task and keep its worktree",
			pathParams: []any{controllers.TaskPreparationTokenParam{}},
			resps: []respUnit{
				{http.StatusNoContent, nil},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/orchestrators/{id}", id: "getOrchestrator", tag: "sessions",
			summary:    "Fetch one orchestrator session",
			pathParams: []any{controllers.OrchestratorIDParam{}},
			resps: []respUnit{
				{http.StatusOK, controllers.SessionResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
	}
}

// prOperations declares the PR action operations. These live in the SCM lane:
// the handler delegates to a PRService backed by the SCM provider. A nil
// PRService (SCM not configured) returns 501 for both routes.
func prOperations() []operation {
	return []operation{
		{
			method: http.MethodPost, path: "/api/v1/prs/{id}/merge", id: "mergePR", tag: "prs",
			summary:    "Merge a pull request (squash, merge commit, or rebase)",
			pathParams: []any{controllers.PRIDParam{}},
			reqBody:    controllers.MergePRRequest{},
			resps: []respUnit{
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusOK, controllers.MergePRResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/prs/{id}/dequeue", id: "dequeuePR", tag: "prs",
			summary:    "Remove a pull request from its base branch's merge queue",
			pathParams: []any{controllers.PRIDParam{}},
			reqBody:    controllers.DequeuePRRequest{},
			resps: []respUnit{
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusOK, controllers.DequeuePRResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/prs/{id}/stack", id: "getPRStack", tag: "prs",
			summary:    "Read a pull request's stack, or the open pull request it could be stacked on",
			pathParams: []any{controllers.PRIDParam{}, controllers.PRStackQuery{}},
			resps: []respUnit{
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusOK, controllers.GetPRStackResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/prs/{id}/stack", id: "addPRToStack", tag: "prs",
			summary:    "Stack a pull request on the open pull request it is based on",
			pathParams: []any{controllers.PRIDParam{}},
			reqBody:    controllers.AddPRToStackRequest{},
			resps: []respUnit{
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusOK, controllers.GetPRStackResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/prs/{id}/stack/merge", id: "mergePRStack", tag: "prs",
			summary:    "Merge a pull request and the unmerged layers below it, all or nothing",
			pathParams: []any{controllers.PRIDParam{}},
			reqBody:    controllers.MergePRStackRequest{},
			resps: []respUnit{
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusOK, controllers.MergePRStackResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusConflict, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/prs/{id}/resolve-comments", id: "resolveComments", tag: "prs",
			summary:    "Resolve review threads on a pull request",
			pathParams: []any{controllers.PRIDParam{}},
			reqBody:    nil, // body is optional: omitting it resolves all unresolved threads
			resps: []respUnit{
				{http.StatusOK, controllers.ResolveCommentsResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/prs/{id}/state", id: "changePRState", tag: "prs",
			summary:    "Close, reopen, mark ready, or convert a pull request to draft",
			pathParams: []any{controllers.PRIDParam{}},
			reqBody:    controllers.ChangePRStateRequest{},
			resps: []respUnit{
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusOK, controllers.ChangePRStateResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/prs/{id}/comments", id: "postPRComment", tag: "prs",
			summary:    "Post a pull request conversation comment or review-thread reply",
			pathParams: []any{controllers.PRIDParam{}},
			reqBody:    controllers.PostPRCommentRequest{},
			resps: []respUnit{
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusOK, controllers.PostPRCommentResponse{}},
				{http.StatusForbidden, envelope.APIError{}},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodPost, path: "/api/v1/prs/{id}/details", id: "loadPRDetails", tag: "prs",
			summary:    "Read a tracked pull request's details from its provider when none are stored",
			pathParams: []any{controllers.PRIDParam{}},
			reqBody:    controllers.LoadPRDetailsRequest{},
			resps: []respUnit{
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusNoContent, nil},
				{http.StatusNotFound, envelope.APIError{}},
				{http.StatusUnprocessableEntity, envelope.APIError{}},
				{http.StatusNotImplemented, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/prs/{id}/attachment-access", id: "getPRAttachmentAccess", tag: "prs",
			summary:    "Whether files can be attached to a pull request's comments, and where they would be stored",
			pathParams: []any{controllers.PRIDParam{}, controllers.PRAttachmentAccessQuery{}},
			resps: []respUnit{
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusOK, controllers.PRAttachmentAccessResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
			},
		},
		{
			method: http.MethodGet, path: "/api/v1/prs/{id}/merge-access", id: "getPRMergeAccess", tag: "prs",
			summary:    "Whether the signed-in account may merge a pull request past its branch's rules",
			pathParams: []any{controllers.PRIDParam{}, controllers.PRMergeAccessQuery{}},
			resps: []respUnit{
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusOK, controllers.PRMergeAccessResponse{}},
				{http.StatusNotFound, envelope.APIError{}},
			},
		},
		// GitHub PAT + repos (local daemon storage)
		{
			method: http.MethodPut, path: "/api/v1/github/pat", id: "putGitHubPAT", tag: "github",
			summary: "Store a GitHub personal access token locally",
			reqBody: controllers.PutGitHubPATRequest{},
			resps:   []respUnit{{http.StatusOK, map[string]string{"status": "ok"}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}},
		},
		{
			method: http.MethodDelete, path: "/api/v1/github/pat", id: "deleteGitHubPAT", tag: "github",
			summary: "Remove the stored GitHub personal access token",
			resps:   []respUnit{{http.StatusOK, map[string]string{"status": "ok"}}, {http.StatusInternalServerError, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/github/status", id: "getGitHubStatus", tag: "github",
			summary: "Report whether a GitHub token is stored and the GitHub username AO is signed in as",
			resps:   []respUnit{{http.StatusOK, controllers.GitHubStatusResponse{}}, {http.StatusInternalServerError, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/github/repos", id: "listGitHubRepos", tag: "github",
			summary: "List repositories accessible with the stored GitHub token",
			resps:   []respUnit{{http.StatusOK, map[string]any{"repos": []githubpat.Repo{}}}, {http.StatusUnauthorized, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}},
		},
		{
			method: http.MethodGet, path: "/api/v1/github/repository", id: "getGitHubRepository", tag: "github",
			summary:    "Resolve a github.com repository URL to GitHub's current owner/name and the owner's avatar",
			pathParams: []any{controllers.GitHubRepositoryQuery{}},
			resps:      []respUnit{{http.StatusOK, controllers.GitHubRepositoryResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusServiceUnavailable, envelope.APIError{}}},
		},
	}
}

func awakeOperations() []operation {
	common := func(method, path, id string, body any) operation {
		return operation{method: method, path: path, id: id, tag: "settings", summary: "Manage desktop Stay Awake", reqBody: body, resps: []respUnit{{http.StatusOK, domain.AwakeState{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusInternalServerError, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}}}
	}
	return []operation{
		common(http.MethodGet, "/api/v1/awake", "getAwake", nil),
		common(http.MethodPost, "/api/v1/awake/sessions", "startAwake", domain.StartAwakeRequest{}),
		common(http.MethodPost, "/api/v1/awake/stop", "stopAwake", nil),
		common(http.MethodPost, "/api/v1/awake/resume", "resumeAwake", nil),
	}
}

func dictationOperations() []operation {
	getResponses := []respUnit{{http.StatusOK, controllers.DictationStatusResponse{}}, {http.StatusNotImplemented, envelope.APIError{}}}
	changeResponses := []respUnit{{http.StatusOK, controllers.DictationStatusResponse{}}, {http.StatusBadRequest, envelope.APIError{}}, {http.StatusConflict, envelope.APIError{}}, {http.StatusNotImplemented, envelope.APIError{}}}
	return []operation{
		{method: http.MethodGet, path: "/api/v1/dictation", id: "getDictation", tag: "dictation", summary: "List local dictation models and installation progress", resps: getResponses},
		{method: http.MethodPost, path: "/api/v1/dictation", id: "changeDictation", tag: "dictation", summary: "Install, select or delete a local speech model", reqBody: controllers.DictationRequest{}, resps: changeResponses},
		{method: http.MethodGet, path: "/api/v1/dictation/stream", id: "streamDictation", tag: "dictation", summary: "Stream 16 kHz mono float32 audio to local dictation over WebSocket", pathParams: []any{dictationStreamQuery{}}, resps: []respUnit{{http.StatusSwitchingProtocols, nil}}},
	}
}
